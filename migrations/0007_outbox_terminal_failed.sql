-- Outbox transport errors are stored in error_message.
WITH legacy AS (
  SELECT id, UPPER(REPLACE(COALESCE(error_message, ''), '_', ' ')) AS error
  FROM outbox WHERE status = 'failed' AND attempts < 3
)
UPDATE outbox SET attempts = 3
WHERE id IN (
  SELECT id FROM legacy WHERE INSTR(error, 'HTTP 4') > 0
    AND SUBSTR(error, INSTR(error, 'HTTP 4') + 5, 3) GLOB '4[0-9][0-9]'
    AND SUBSTR(error, INSTR(error, 'HTTP 4') + 5, 3) NOT IN ('408', '429')
);
