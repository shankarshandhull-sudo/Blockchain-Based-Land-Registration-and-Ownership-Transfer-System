import { Router } from "express";
import multer from "multer";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress, keccak256 } from "viem";
import Property from "./models/Property.js";
import { client, contract, errorText } from "./chain.js";
import { requireAuth, requireRole, optionalAuth } from "./auth.js";

export const router = Router();

const STATUS = ["None", "Registered", "TransferPending"];
const TRANSFER_STATE = ["None", "Requested", "Accepted"];

// Uploaded documents are stored off-chain, named by their hash.
const UPLOAD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "uploads");
await fs.mkdir(UPLOAD_DIR, { recursive: true });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const isLandId = (v) => /^\d+$/.test(String(v ?? ""));
const notFound = (err) => errorText(err).includes("Property not found");

// Read one property from the smart contract.
async function readChain(landId, { history = true } = {}) {
  const [prop, transfer, hist] = await Promise.all([
    client.readContract({ ...contract, functionName: "getProperty", args: [landId] }),
    client.readContract({ ...contract, functionName: "getTransfer", args: [landId] }),
    history
      ? client.readContract({ ...contract, functionName: "getOwnershipHistory", args: [landId] })
      : Promise.resolve(null),
  ]);
  const [owner, docHash, status] = prop;
  const [buyer, state] = transfer;
  return {
    owner,
    docHash,
    status: STATUS[status],
    pendingTransfer: status === 2 ? { buyer, state: TRANSFER_STATE[state] } : null,
    ...(hist ? { history: hist.map((h) => ({ owner: h.owner, timestamp: Number(h.timestamp) })) } : {}),
  };
}

async function existsOnChain(landId) {
  try {
    await readChain(landId, { history: false });
    return true;
  } catch (err) {
    if (notFound(err)) return false;
    throw err;
  }
}

// ---------- Registrar: create a property draft from a document + details (UC-02, part 1) ----------
// The backend hashes the document. The Registrar's wallet then sends registerProperty()
// with that hash, and /confirm checks that the chain matches.
router.post(
  "/properties",
  requireAuth,
  requireRole("registrar"),
  upload.single("file"),
  async (req, res) => {
    try {
      const { landId, ownerWallet, address, surveyNo, area } = req.body ?? {};
      if (!isLandId(landId)) return res.status(400).json({ error: "landId must be a number" });
      if (!ownerWallet || !isAddress(ownerWallet, { strict: false })) {
        return res.status(400).json({ error: "A valid ownerWallet is required" });
      }
      if (!address?.trim() || !surveyNo?.trim()) {
        return res.status(400).json({ error: "address and surveyNo are required" });
      }
      if (!req.file) return res.status(400).json({ error: "A document file is required" });

      const id = BigInt(landId).toString();
      // A draft that never reached the chain (for example a rejected MetaMask transaction)
      // may be re-submitted. A registered property may not.
      const existing = await Property.findOne({ landId: id });
      if (existing?.status === "registered") {
        return res.status(409).json({ error: "This Land ID is already registered" });
      }
      if (await existsOnChain(BigInt(id))) {
        return res.status(409).json({ error: "This Land ID is already registered on-chain" });
      }

      const docHash = keccak256(req.file.buffer);
      await fs.writeFile(path.join(UPLOAD_DIR, docHash.slice(2)), req.file.buffer);

      const fields = {
        landId: id,
        ownerWallet: getAddress(ownerWallet).toLowerCase(),
        address: address.trim(),
        surveyNo: surveyNo.trim(),
        area: String(area ?? "").trim(),
        docHash,
        docName: req.file.originalname,
        status: "draft",
        createdBy: req.user.address,
      };
      if (existing) {
        existing.set(fields);
        await existing.save();
      } else {
        await Property.create(fields);
      }

      res.status(201).json({
        landId: id,
        ownerWallet: getAddress(ownerWallet),
        docHash,
        status: "draft",
        next: "Send registerProperty(landId, owner, docHash) from the Registrar wallet, then call /confirm",
      });
    } catch (err) {
      res.status(500).json({ error: errorText(err) });
    }
  },
);

// ---------- Registrar: confirm the on-chain registration (UC-02, part 2) ----------
router.post(
  "/properties/:landId/confirm",
  requireAuth,
  requireRole("registrar"),
  async (req, res) => {
    try {
      if (!isLandId(req.params.landId)) return res.status(400).json({ error: "landId must be a number" });
      const id = BigInt(req.params.landId).toString();
      const record = await Property.findOne({ landId: id });
      if (!record) return res.status(404).json({ error: "No draft record for this Land ID" });
      if (record.status === "registered") return res.json({ landId: id, status: "registered" });

      let chain;
      try {
        chain = await readChain(BigInt(id), { history: false });
      } catch (err) {
        if (notFound(err)) return res.status(409).json({ error: "Not registered on-chain yet" });
        throw err;
      }
      if (
        chain.docHash.toLowerCase() !== record.docHash.toLowerCase() ||
        chain.owner.toLowerCase() !== record.ownerWallet
      ) {
        return res.status(409).json({ error: "On-chain owner or document hash does not match the draft" });
      }

      const txHash = String(req.body?.txHash ?? "");
      if (/^0x[0-9a-fA-F]{64}$/.test(txHash)) record.txHash = txHash;
      record.status = "registered";
      await record.save();
      res.json({ landId: id, status: "registered", txHash: record.txHash ?? null });
    } catch (err) {
      res.status(500).json({ error: errorText(err) });
    }
  },
);

// ---------- Any logged-in user: list registered properties (owner is read from the chain) ----------
// Optional filter: ?mine=1 shows only properties the logged-in wallet owns on-chain.
router.get("/properties", requireAuth, async (req, res) => {
  try {
    const records = await Property.find({ status: "registered" }).sort({ createdAt: -1 }).limit(100);
    let rows = await Promise.all(
      records.map(async (p) => {
        const base = {
          landId: p.landId,
          address: p.address,
          surveyNo: p.surveyNo,
          area: p.area,
          docName: p.docName,
          txHash: p.txHash ?? null,
        };
        try {
          const c = await readChain(BigInt(p.landId), { history: false });
          return { ...base, owner: c.owner, status: c.status, pendingTransfer: c.pendingTransfer };
        } catch {
          return { ...base, owner: null, status: "Unknown", pendingTransfer: null };
        }
      }),
    );
    if (req.query.mine) {
      const me = req.user.address.toLowerCase();
      rows = rows.filter((r) => r.owner?.toLowerCase() === me);
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

// ---------- Anyone: one property (UC-03, UC-09). Off-chain details only for logged-in users ----------
router.get("/properties/:landId", optionalAuth, async (req, res) => {
  if (!isLandId(req.params.landId)) return res.status(400).json({ error: "landId must be a number" });
  try {
    const id = BigInt(req.params.landId);
    const chain = await readChain(id);
    let metadata;
    if (req.user) {
      const p = await Property.findOne({ landId: id.toString() });
      if (p) {
        metadata = { address: p.address, surveyNo: p.surveyNo, area: p.area, docName: p.docName, txHash: p.txHash ?? null };
      }
    }
    res.json({ landId: id.toString(), ...chain, metadata });
  } catch (err) {
    res.status(notFound(err) ? 404 : 500).json({ error: errorText(err) });
  }
});

// ---------- Logged-in user: check a document against the on-chain hash (UC-11) ----------
router.post("/verify-document", requireAuth, upload.single("file"), async (req, res) => {
  try {
    if (!isLandId(req.body?.landId)) return res.status(400).json({ error: "landId must be a number" });
    if (!req.file) return res.status(400).json({ error: "A document file is required" });
    const fileHash = keccak256(req.file.buffer);
    const chain = await readChain(BigInt(req.body.landId), { history: false });
    res.json({
      landId: BigInt(req.body.landId).toString(),
      fileHash,
      onChainHash: chain.docHash,
      match: fileHash.toLowerCase() === chain.docHash.toLowerCase(),
    });
  } catch (err) {
    res.status(notFound(err) ? 404 : 500).json({ error: errorText(err) });
  }
});