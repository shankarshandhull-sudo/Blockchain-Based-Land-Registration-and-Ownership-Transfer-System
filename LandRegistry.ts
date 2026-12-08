import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("LandRegistryModule", (m) => {
  const deployer = m.getAccount(0); // becomes admin and Registrar
  const registry = m.contract("LandRegistry", [deployer]);
  return { registry };
});