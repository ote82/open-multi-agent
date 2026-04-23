# Payroll Export Overview

The payroll export writes one header row into `dbo.PayrollExportHeader` and one
or more detail rows into `dbo.PayrollExportLine`.

Delta export mode is controlled by the feature flag `EnableDeltaPayrollExport`.
When the flag is off, the full payroll export is generated.

The owner for field mapping changes is Payroll Operations. Mapping changes are
reviewed before the next scheduled export.
