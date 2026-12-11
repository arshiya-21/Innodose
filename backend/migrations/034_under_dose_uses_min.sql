-- Under Dose now reads its tolerance from MIN (% below expected); it used to read MAX.
-- Carry the saved value across so the limit stays the same (e.g. 0 / 5 becomes 5 / 5).
UPDATE alert_tolerances
   SET min_tolerance = max_tolerance
 WHERE alert_type = 'Under Dose' AND (min_tolerance IS NULL OR min_tolerance = 0) AND max_tolerance > 0;
