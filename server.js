import "dotenv/config";
import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import { client, contract, isRegistrar, errorText } from "./chain.js";
import { router as authRouter, requireAuth, requireRole } from "./auth.js";
import { router as propertiesRouter } from "./properties.js";
import User from "./models/User.js";
import dns from "node:dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const { MONGODB_URI, PORT = 4000 } = process.env;
if (!MONGODB_URI) {
  console.error("Missing MONGODB_URI in backend/.env");
  process.exit(1);
}
await mongoose.connect(MONGODB_URI);
console.log("MongoDB connected");

const app = express();
app.use(cors());
app.use(express.json());

// ---------- public routes ----------
app.get("/health", (req, res) => res.json({ ok: true }));

app.get("/api/chain", async (req, res) => {
  try {
    const [chainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
    res.json({ chainId, blockNumber: blockNumber.toString(), contract: contract.address });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

app.get("/api/role/:address", async (req, res) => {
  try {
    res.json({ address: req.params.address, isRegistrar: await isRegistrar(req.params.address) });
  } catch (err) {
    res.status(400).json({ error: errorText(err) });
  }
});

// ---------- login ----------
app.use("/api/auth", authRouter);

// ---------- properties and document verification ----------
app.use("/api", propertiesRouter);

// ---------- routes that need a login ----------
app.get("/api/me", requireAuth, async (req, res) => {
  try {
    const user = await User.findOne({ walletAddress: req.user.address.toLowerCase() });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ address: req.user.address, role: user.role, name: user.name });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

app.put("/api/me", requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name ?? "").trim().slice(0, 80);
    const user = await User.findOneAndUpdate(
      { walletAddress: req.user.address.toLowerCase() },
      { name },
      { returnDocument: "after" },
    );
    res.json({ address: req.user.address, role: user.role, name: user.name });
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

// Registrar only: shows that role-based access control works at the API level.
app.get("/api/users", requireAuth, requireRole("registrar"), async (req, res) => {
  try {
    const users = await User.find({}, "walletAddress name role lastLoginAt").sort({ createdAt: -1 });
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: errorText(err) });
  }
});

app.listen(PORT, () => console.log(`Backend running on http://localhost:${PORT}`));