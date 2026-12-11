-- (No change.) innodose_casting_details_v2 belongs to the machine's data logger: Inodose only reads it and never
-- alters it. A missing `DOSAGE / SEC` (or LADLE, ...) column is read as empty instead — see src/lib/castingColumns.ts.
SELECT 1;
