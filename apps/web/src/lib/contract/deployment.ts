import { getAddress, isAddress, type Address } from "viem";

export const SEPOLIA_CHAIN_ID = 11155111;
const configuredAddress =
  process.env.NEXT_PUBLIC_CONTRACT_ADDRESS?.trim() ||
  "0xE76834eE976f300743C6ef5e93ed20Ac4deD26d2";

export const studentAttendanceAddress: Address | undefined =
  configuredAddress && isAddress(configuredAddress)
    ? getAddress(configuredAddress)
    : undefined;

export const isStudentAttendanceConfigured = Boolean(studentAttendanceAddress);
