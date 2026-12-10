// Local development only: runs a MongoDB server on 127.0.0.1:27019 with data kept in server/data/mongo.
// Production uses its own MongoDB (see deploy/README.md).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryServer } from 'mongodb-memory-server';

const dbPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'mongo');
fs.mkdirSync(dbPath, { recursive: true });

const server = await MongoMemoryServer.create({ instance: { port: 27019, ip: '127.0.0.1', dbPath, storageEngine: 'wiredTiger' } });
console.log(`Local MongoDB running at ${server.getUri()} (data in ${dbPath}). Press Ctrl+C to stop.`);

const stop = async () => { await server.stop({ doCleanup: false }); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
