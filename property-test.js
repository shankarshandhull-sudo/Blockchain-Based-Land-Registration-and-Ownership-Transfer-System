// Tests property registration and document verification.
// Part A always runs (throwaway wallet). Part B runs only if REGISTRAR_PRIVATE_KEY is set:
// it registers a real demo property on Sepolia using your Registrar TEST account.
//
//   node --env-file=.env scripts/property-test.js
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createPublicClient, createWalletClient, http } from "viem";
import { sepolia } from "viem/chains";
import abi from "../src/abi.json" with { type: "json" };

const BASE = process.env.BASE_URL ?? "http://localhost:4000";
const { RPC_URL, CONTRACT_ADDRESS, REGISTRAR_PRIVATE_KEY } = process.env;

async function call(method, path, { body, token } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function upload(path, token, fields, fileText, fileName) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("file", new Blob([fileText], { type: "text/plain" }), fileName);
  const res = await fetch(BASE + path, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: fd });
  return { status: res.status, body: await res.json() };
}

async function login(account) {
  const n = await call("POST", "/api/auth/nonce", { body: { address: account.address } });
  const signature = await account.signMessage({ message: n.body.message });
  const l = await call("POST", "/api/auth/login", { body: { address: account.address, signature } });
  return l.body;
}

// ---------- Part A: a normal user must not be able to create properties ----------
const user = privateKeyToAccount(generatePrivateKey());
const userSession = await login(user);
console.log("A1. Normal user login          -> role =", userSession.role);

const denied = await upload(
  "/api/properties", userSession.token,
  { landId: "1", ownerWallet: user.address, address: "x", surveyNo: "x" }, "x", "x.txt",
);
console.log("A2. Normal user creates property ->", denied.status, "(expected 403)");

const missing = await upload("/api/verify-document", userSession.token, { landId: "999999999" }, "x", "x.txt");
console.log("A3. Verify unknown property      ->", missing.status, "(expected 404)");

// ---------- Part B: full registrar flow on Sepolia ----------
if (!REGISTRAR_PRIVATE_KEY) {
  console.log("\nPart B skipped (REGISTRAR_PRIVATE_KEY not set).");
  process.exit(0);
}
const key = REGISTRAR_PRIVATE_KEY.startsWith("0x") ? REGISTRAR_PRIVATE_KEY : `0x${REGISTRAR_PRIVATE_KEY}`;
const registrar = privateKeyToAccount(key);
const session = await login(registrar);
console.log("\nB1. Registrar login            -> role =", session.role, "(expected registrar)");
if (session.role !== "registrar") process.exit(1);

const landId = String(Math.floor(Date.now() / 1000));
const owner = privateKeyToAccount(generatePrivateKey()).address; // throwaway owner address
const text = `Demo sale deed for land ${landId}`;

const draft = await upload(
  "/api/properties", session.token,
  { landId, ownerWallet: owner, address: "Plot 12, Demo Nagar", surveyNo: `SY-${landId.slice(-4)}`, area: "250 sq m" },
  text, "deed.txt",
);
console.log("B2. Create draft + hash        ->", draft.status, "| hash =", draft.body.docHash?.slice(0, 18) + "...");

const publicClient = createPublicClient({ chain: sepolia, transport: http(RPC_URL) });
const wallet = createWalletClient({ account: registrar, chain: sepolia, transport: http(RPC_URL) });
const txHash = await wallet.writeContract({
  address: CONTRACT_ADDRESS, abi, functionName: "registerProperty",
  args: [BigInt(landId), owner, draft.body.docHash],
});
console.log("B3. registerProperty sent      -> tx", txHash);
await publicClient.waitForTransactionReceipt({ hash: txHash });
console.log("B4. Transaction confirmed on Sepolia");

const confirm = await call("POST", `/api/properties/${landId}/confirm`, { token: session.token, body: { txHash } });
console.log("B5. Confirm                    ->", confirm.status, JSON.stringify(confirm.body));

const one = await call("GET", `/api/properties/${landId}`, { token: session.token });
console.log("B6. Read property              ->", one.status, "| status =", one.body.status, "| address =", one.body.metadata?.address);

const good = await upload("/api/verify-document", session.token, { landId }, text, "deed.txt");
console.log("B7. Verify original document   ->", good.status, "| match =", good.body.match, "(expected true)");

const bad = await upload("/api/verify-document", session.token, { landId }, text + " (edited)", "deed.txt");
console.log("B8. Verify edited document     ->", bad.status, "| match =", bad.body.match, "(expected false)");
console.log("\nDemo Land ID:", landId);