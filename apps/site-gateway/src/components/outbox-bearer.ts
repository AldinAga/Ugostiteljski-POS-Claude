/**
 * SQL `SET` fragment that removes the employee assertion from an outbox row's payload.
 *
 * Void events carry the cloud-signed employee assertion (core/employee-assertion.ts) so cloud-api
 * can verify who voided. It is a bearer statement valid for hours: it must stay in the row while
 * the event is pending (it is what gets sent), but not once the row is settled -- delivered,
 * dead-lettered by the cloud's refusal, or skipped by an operator -- where anyone with read
 * access to this SQLite file could lift a manager's assertion. Applied in the same UPDATE that
 * settles the row, so there is no window where a settled row still holds it.
 *
 * A payload that is not valid JSON (a corrupt row being dead-lettered) is left as it is.
 */
export const CLEAR_EMPLOYEE_ASSERTION_SQL = `payload = CASE WHEN json_valid(payload)
  THEN json_remove(payload, '$.employeeAssertion') ELSE payload END`;
