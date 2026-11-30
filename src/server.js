import { app } from './app.js';
import { connectDatabase } from './config/database.js';
import { env, validateEnv } from './config/env.js';
import './models/index.js';

validateEnv();

app.listen(env.port, () => {
  console.log(`API listening on port ${env.port}`);
  connectDatabase()
    .then(() => console.log('Database connected'))
    .catch((err) => {
      console.error('Database connection failed:', err);
      process.exit(1);
    });
});
