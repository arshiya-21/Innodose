/**
 * Adds every COMPONENT ID that appears in the machine's dose data (innodose_casting_details_v2) but is not in the
 * component master yet — at start-up and then every 5 minutes, so a new component from the machine shows up by itself.
 * Values come from that component's NEWEST dose row (same as release/insert_components_from_casting.sql):
 *   pouring_time_sec = POURING TIME, expected_dosage_gms = WEIGHT OF INOCULANT,
 *   flow_rate_gms_sec = WEIGHT OF INOCULANT / POURING TIME, bunch_weight_kg = WEIGHT OF CASTING, pattern = PATTERN ID
 * and, when the customer's component_properties has the same component, name / grade / temperature / bunch weight / pattern.
 * Existing components are never changed (edit them in Configurations -> Components).
 * Components the plant deleted (listed in components_deleted) are never added back.
 */
import mysql, { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { log } from './logger.ts';

const compLog = log.child('components');
const EVERY_MS = 5 * 60_000;

function makePool(): Pool | null {
  if ((process.env.ADMIN_DRIVER ?? 'memory') !== 'mysql') return null;
  return mysql.createPool({
    host: process.env.MYSQL_HOST ?? 'localhost',
    port: Number(process.env.MYSQL_PORT ?? 3306),
    user: process.env.MYSQL_USER ?? 'root',
    password: process.env.MYSQL_PASSWORD ?? '',
    database: process.env.MYSQL_DATABASE ?? 'inodose_test',
    waitForConnections: true, enableKeepAlive: true, keepAliveInitialDelay: 10000, connectionLimit: 1,
  });
}

async function columnsOf(p: Pool, table: string): Promise<Set<string>> {
  const [rows] = await p.query<RowDataPacket[]>(
    'SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', [table],
  );
  return new Set(rows.map((r) => String(r.c ?? r.COLUMN_NAME)));
}

export async function addMissingComponents(p: Pool): Promise<number> {
  const cast = await columnsOf(p, 'innodose_casting_details_v2');
  if (!cast.has('COMPONENT ID')) return 0;
  const col = (n: string, fallback = 'NULL') => (cast.has(n) ? `c.\`${n}\`` : fallback);
  const cp = await columnsOf(p, 'component_properties');
  const useCp = ['component_id', 'component_name', 'metal_grade', 'bunch_weight', 'pattern_no', 'Pouring_Temp_Min', 'Pouring_Temp_Max'].every((n) => cp.has(n));
  const cpv = (n: string) => (useCp ? `cp.\`${n}\`` : 'NULL');
  const [res] = await p.query<ResultSetHeader>(
    // INSERT IGNORE: one odd row (duplicate after trimming, out-of-range value) must not stop every other new component.
    `INSERT IGNORE INTO components
       (component_id, name, pouring_temp_min_c, pouring_temp_max_c, pouring_time_sec, flow_rate_gms_sec,
        expected_dosage_gms, grade, pattern, bunch_weight_kg, active, updated_by)
     SELECT
       LEFT(TRIM(REPLACE(c.\`COMPONENT ID\`, CHAR(0), '')), 20),
       LEFT(TRIM(COALESCE(NULLIF(${cpv('component_name')}, ''), c.\`COMPONENT ID\`)), 255),
       COALESCE(${cpv('Pouring_Temp_Min')}, 0),
       COALESCE(${cpv('Pouring_Temp_Max')}, 0),
       ROUND(COALESCE(${col('POURING TIME')}, 0)),
       COALESCE(ROUND(${col('WEIGHT OF INOCULANT')} / NULLIF(${col('POURING TIME')}, 0), 2), 0),
       ROUND(COALESCE(${col('WEIGHT OF INOCULANT')}, 0)),
       LEFT(COALESCE(${cpv('metal_grade')}, ''), 20),
       LEFT(TRIM(COALESCE(NULLIF(${cpv('pattern_no')}, ''), ${col('PATTERN ID')}, '')), 50),
       ROUND(COALESCE(${cpv('bunch_weight')}, ${col('WEIGHT OF CASTING')}, 0)),
       1,
       'from dose data'
     FROM innodose_casting_details_v2 c
     JOIN (
       SELECT MAX(id) AS last_id
         FROM innodose_casting_details_v2
        WHERE \`COMPONENT ID\` IS NOT NULL AND TRIM(REPLACE(\`COMPONENT ID\`, CHAR(0), '')) <> ''
        GROUP BY LEFT(TRIM(REPLACE(\`COMPONENT ID\`, CHAR(0), '')), 20)
     ) latest ON latest.last_id = c.id
     ${useCp ? 'LEFT JOIN component_properties cp ON cp.component_id = c.`COMPONENT ID`' : ''}
     WHERE NOT EXISTS (SELECT 1 FROM components x WHERE x.component_id = LEFT(TRIM(REPLACE(c.\`COMPONENT ID\`, CHAR(0), '')), 20))
       AND NOT EXISTS (SELECT 1 FROM components_deleted d WHERE d.component_id = LEFT(TRIM(REPLACE(c.\`COMPONENT ID\`, CHAR(0), '')), 20))`,
  );
  return res.affectedRows ?? 0;
}

export function startAutoComponents(): void {
  const p = makePool();
  if (!p) return;
  const run = async () => {
    try {
      const n = await addMissingComponents(p);
      if (n) compLog.info(`added ${n} component(s) from the dose data`);
    } catch (e) {
      compLog.error(`could not add components from the dose data: ${(e as Error).message}`);
    }
  };
  setTimeout(() => void run(), 5_000).unref();
  setInterval(() => void run(), EVERY_MS).unref();
}
