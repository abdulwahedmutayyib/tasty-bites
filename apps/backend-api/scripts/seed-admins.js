'use strict';
const crypto = require('node:crypto');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
function hash(password) { const salt = crypto.randomBytes(16).toString('hex'); return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`; }
async function main() {
  const ownerEmail = process.env.SEED_OWNER_EMAIL, ownerPassword = process.env.SEED_OWNER_PASSWORD;
  const branchEmail = process.env.SEED_BRANCH_ADMIN_EMAIL, branchPassword = process.env.SEED_BRANCH_ADMIN_PASSWORD;
  if (!ownerEmail || !ownerPassword || !branchEmail || !branchPassword) throw new Error('Set SEED_OWNER_EMAIL, SEED_OWNER_PASSWORD, SEED_BRANCH_ADMIN_EMAIL, and SEED_BRANCH_ADMIN_PASSWORD.');
  const branch = await pool.query('SELECT id FROM branches WHERE is_active ORDER BY id LIMIT 1');
  if (!branch.rowCount) throw new Error('Create an active branch before seeding administrators.');
  await pool.query(`INSERT INTO users(email,display_name,role,password_hash) VALUES($1,'Local Owner','ADMIN',$2)
    ON CONFLICT(email) DO UPDATE SET role='ADMIN',branch_id=NULL,password_hash=EXCLUDED.password_hash`, [ownerEmail, hash(ownerPassword)]);
  await pool.query(`INSERT INTO users(email,display_name,role,branch_id,password_hash) VALUES($1,'Local Branch Admin','BRANCH_ADMIN',$2,$3)
    ON CONFLICT(email) DO UPDATE SET role='BRANCH_ADMIN',branch_id=EXCLUDED.branch_id,password_hash=EXCLUDED.password_hash`, [branchEmail, branch.rows[0].id, hash(branchPassword)]);
  console.log(`Seeded local admins; branch admin assigned to branch ${branch.rows[0].id}.`);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => pool.end());
