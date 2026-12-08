// Tests wallet login end to end using a throwaway wallet (never funded, never reused).
// Run the server first, then: node scripts/login-test.js
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const BASE = process.env.BASE_URL ?? "http://localhost:4000";

async function call(method, path, { body, token } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const account = privateKeyToAccount(generatePrivateKey());
console.log("Test wallet:", account.address);

const nonce = await call("POST", "/api/auth/nonce", { body: { address: account.address } });
console.log("1. Get nonce            ->", nonce.status);

const signature = await account.signMessage({ message: nonce.body.message });
const login = await call("POST", "/api/auth/login", { body: { address: account.address, signature } });
console.log("2. Login                ->", login.status, "| role =", login.body.role);

const me = await call("GET", "/api/me", { token: login.body.token });
console.log("3. /api/me              ->", me.status, JSON.stringify(me.body));

const users = await call("GET", "/api/users", { token: login.body.token });
console.log("4. /api/users           ->", users.status, "(expected 403 for a normal user)");

const noToken = await call("GET", "/api/me");
console.log("5. /api/me, no token    ->", noToken.status, "(expected 401)");

const replay = await call("POST", "/api/auth/login", { body: { address: account.address, signature } });
console.log("6. Replay same signature->", replay.status, "(expected 401)");