import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { connectDatabase } from "../config/database.js";
import { Role, User, UserRole } from "../models/index.js";

const required = ["OWNER_NAME", "OWNER_EMAIL", "OWNER_PASSWORD"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length)
  throw new Error(`Missing bootstrap variables: ${missing.join(", ")}`);
if (process.env.OWNER_PASSWORD.length < 12)
  throw new Error("OWNER_PASSWORD must be at least 12 characters");

await connectDatabase();
try {
  const ownerRole = await Role.findOneAndUpdate(
    { code: "OWNER" },
    { $setOnInsert: { code: "OWNER", name: "Owner" } },
    { upsert: true, new: true },
  );
  const existingOwner = await UserRole.findOne({
    roleId: ownerRole.id,
    scopeType: "GLOBAL",
    scopeId: null,
  });
  if (existingOwner)
    throw new Error(
      "A global Owner already exists; bootstrap is one-time only",
    );
  const email = process.env.OWNER_EMAIL.toLowerCase();
  if (await User.exists({ email }))
    throw new Error("A user already exists with OWNER_EMAIL");
  const user = await User.create({
    name: process.env.OWNER_NAME,
    email,
    phone: process.env.OWNER_PHONE || undefined,
    passwordHash: await bcrypt.hash(process.env.OWNER_PASSWORD, 12),
    status: "ACTIVE",
  });
  await UserRole.create({
    userId: user.id,
    roleId: ownerRole.id,
    scopeType: "GLOBAL",
  });
  console.log(`Owner bootstrap complete for ${user.email}`);
} finally {
  await mongoose.disconnect();
}
