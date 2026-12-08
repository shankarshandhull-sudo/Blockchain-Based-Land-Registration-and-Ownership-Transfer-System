import { Router } from "express";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { getAddress, isAddress, recoverMessageAddress } from "viem";
import User from "./models/User.js";
import { isRegistrar, errorText } from "./chain.js";

const { JWT_SECRET } = process.env;
if (!JWT_SECRET) {
  console.error("Missing JWT_SECRET in backend/.env");
  process.exit(1);
}

const NONCE_MINUTES = 5;
const loginMessage = (address, nonce) => `Land Registry login\nAddress: ${address}\nNonce: ${nonce}`;

export const router = Router();

// Step 1 of login: the server gives the wallet a one-time message to sign.
router.post("/nonce", async (req, res) => {
  try {
    const { address } = req.body ?? {};
    if (!address || !isAddress(address, { strict: false })) {
      return res.status(400).json({ error: "A valid wallet address is required" });
    }
    const checksum = getAddress(address);
    const nonce = crypto.randomBytes(16).toString("hex");
    await User.findOneAndUpdate(
      { walletAddress: checksum.toLowerCase() },
      { nonce, nonceExpires: new Date(Date.now() + NONCE_MINUTES * 60 * 1000) },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    );
    res.json({ message: loginMessage(checksum, nonce) });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

// Step 2 of login: the wallet sends back its signature. The server checks it,
// looks up the on-chain role, and returns a session token (JWT).
router.post("/login", async (req, res) => {
  try {
    const { address, signature } = req.body ?? {};
    if (!address || !signature || !isAddress(address, { strict: false })) {
      return res.status(400).json({ error: "address and signature are required" });
    }
    const checksum = getAddress(address);
    const user = await User.findOne({ walletAddress: checksum.toLowerCase() });
    if (!user || !user.nonce || !user.nonceExpires || user.nonceExpires < new Date()) {
      return res.status(401).json({ error: "Nonce missing or expired. Request a new one." });
    }

    const recovered = await recoverMessageAddress({
      message: loginMessage(checksum, user.nonce),
      signature,
    });
    if (getAddress(recovered) !== checksum) {
      return res.status(401).json({ error: "Signature does not match this wallet" });
    }

    // The nonce works only once, so a copied signature cannot be replayed.
    user.nonce = undefined;
    user.nonceExpires = undefined;
    user.role = (await isRegistrar(checksum)) ? "registrar" : "user";
    user.lastLoginAt = new Date();
    await user.save();

    const token = jwt.sign({ address: checksum, role: user.role }, JWT_SECRET, { expiresIn: "8h" });
    res.json({ token, address: checksum, role: user.role });
  } catch (err) {
    res.status(400).json({ error: errorText(err) });
  }
});

// ---------- middleware used by other routes ----------
const tokenFrom = (req) => {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
};

export function requireAuth(req, res, next) {
  const token = tokenFrom(req);
  if (!token) return res.status(401).json({ error: "Login required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

// Same as requireAuth, but lets anonymous visitors through (req.user stays empty).
export function optionalAuth(req, res, next) {
  const token = tokenFrom(req);
  if (token) {
    try {
      req.user = jwt.verify(token, JWT_SECRET);
    } catch {
      /* ignore a bad token and treat the visitor as anonymous */
    }
  }
  next();
}

export const requireRole = (role) => (req, res, next) =>
  req.user?.role === role ? next() : res.status(403).json({ error: `Requires the ${role} role` });