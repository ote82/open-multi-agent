# Payroll Export Rules

Rule: Header table
- Export header rows are written to `dbo.PayrollExportHeader`.

Rule: Detail table
- Export detail rows are written to `dbo.PayrollExportLine`.

Rule: Overtime rounding
- If `overtime_minutes < 15`, export overtime minutes as `0`.
- Overtime below 15 minutes is not exported as overtime.
- Otherwise round overtime to the nearest 15-minute block.

Rule: Delta export
- Delta export only runs when `EnableDeltaPayrollExport = true`.
