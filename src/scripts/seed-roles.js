import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { Role } from '../models/index.js';

const roles = ['OWNER', 'EVENT_ADMIN', 'ORG_ADMIN', 'PARTICIPANT', 'VISITOR'];

await connectDatabase();

await Promise.all(
  roles.map((code) =>
    Role.upsert({
      where: { code },
      create: { code, name: code.replace('_', ' ') },
      update: {},
    }),
  ),
);

console.log('Roles seeded');
await disconnectDatabase();
