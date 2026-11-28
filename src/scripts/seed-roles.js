import mongoose from 'mongoose';
import { connectDatabase } from '../config/database.js';
import { Role } from '../models/index.js';
const roles = ['OWNER', 'EVENT_ADMIN', 'ORG_ADMIN', 'PARTICIPANT', 'VISITOR'];
await connectDatabase();
await Promise.all(roles.map((code) => Role.updateOne({ code }, { $setOnInsert: { code, name: code.replace('_', ' ') } }, { upsert: true })));
console.log('Roles seeded');
await mongoose.disconnect();
