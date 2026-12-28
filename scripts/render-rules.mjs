import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const allowedEmail = (process.env.ALLOWED_EMAIL ?? '').trim().toLowerCase();
if (!allowedEmail || !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(allowedEmail)) {
  console.error('Error: ALLOWED_EMAIL must be set to a valid email address.');
  process.exit(1);
}

const templatePath = path.join(rootDir, 'firestore.rules.template');
const outputPath = path.join(rootDir, 'firestore.rules');
const template = fs.readFileSync(templatePath, 'utf8');
const rendered = template.replaceAll('__ALLOWED_EMAIL__', allowedEmail);
fs.writeFileSync(outputPath, rendered, 'utf8');
console.log('Generated firestore.rules (gitignored).');
