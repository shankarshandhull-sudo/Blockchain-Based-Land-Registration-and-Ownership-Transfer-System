import "dotenv/config";
import { createPublicClient, http, getAddress } from "viem";
import { sepolia } from "viem/chains";
import abi from "./abi.json" with { type: "json" };

const { RPC_URL, CONTRACT_ADDRESS } = process.env;
if (!RPC_URL || !CONTRACT_ADDRESS) {
  console.error("Missing RPC_URL or CONTRACT_ADDRESS in backend/.env");
  process.exit(1);
}

// Read-only connection to Sepolia. The backend never holds a private key.
export const client = createPublicClient({ chain: sepolia, transport: http(RPC_URL) });
export const contract = { address: getAddress(CONTRACT_ADDRESS), abi };

export const errorText = (err) => err?.shortMessage || err?.message || "Unknown error";

// Does this wallet hold the Registrar role in the smart contract?
export async function isRegistrar(address) {
  const role = await client.readContract({ ...contract, functionName: "REGISTRAR_ROLE" });
  return client.readContract({
    ...contract,
    functionName: "hasRole",
    args: [role, getAddress(address)],
  });
}