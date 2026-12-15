## ADDED Requirements

### Requirement: Import start dates using workbook date system
The system SHALL interpret numeric start-date cells from the RM workbook using that workbook's Excel date system, and preserve supported textual dates without changing their calendar meaning. It SHALL reject or visibly preserve invalid or ambiguous inputs instead of silently inventing a valid date.

#### Scenario: Numeric start date in Excel 1900 workbook
- **GIVEN** the workbook uses the Excel 1900 date system and a project's numeric start-date cell is 46056
- **WHEN** the workbook is imported
- **THEN** the project's start date represents 03.02.2026 and does not represent year 46056

#### Scenario: Numeric start date in Excel 1904 workbook
- **GIVEN** the workbook uses the Excel 1904 date system and a project's numeric start-date cell is 46056
- **WHEN** the workbook is imported
- **THEN** the project's start date represents 04.02.2030

#### Scenario: Textual dates and empty cells
- **GIVEN** start dates in valid Russian or ISO text formats and an empty cell
- **WHEN** the workbook is imported and passports opened
- **THEN** valid calendar dates retain their meaning and the empty date is displayed as absent

#### Scenario: Numeric edge cases
- **GIVEN** invalid numeric values, the Excel 1900 fictitious leap day or values outside the supported date range
- **WHEN** the workbook is imported
- **THEN** the system does not silently display a fabricated calendar date and reports or preserves the invalid input consistently

#### Scenario: Typed XLSX date in 1904 workbook
- **GIVEN** a 1904 workbook has an ISO date cell `t=d` representing 2026-02-03
- **WHEN** it is imported
- **THEN** its calendar date remains 03.02.2026 without an extra 1904 offset

#### Scenario: Excel error cell
- **GIVEN** a start-date cell contains an Excel error such as #DIV/0!
- **WHEN** the workbook is imported
- **THEN** import fails with a row-specific error rather than replacing the date with empty text

#### Scenario: Export and reimport 1904 workbook
- **GIVEN** a project is imported from a 1904 workbook with numeric start date 46056
- **WHEN** its source rows are exported and the export imported again
- **THEN** the start date remains 04.02.2030

#### Scenario: Numeric text in 1904 workbook
- **GIVEN** a 1904 workbook has start date text `46056`
- **WHEN** the workbook is imported and passport opened
- **THEN** the start date is 04.02.2030

#### Scenario: Numeric text outside the workbook calendar range
- **GIVEN** the start-date cell contains a numeric string with at least five digits, optionally followed by a fractional part, which is outside the workbook calendar's supported range
- **WHEN** the workbook is imported
- **THEN** the import is rejected before upload with the physical row number, instead of storing a value that could be reinterpreted using a different epoch

#### Scenario: Typed XLSX date without a cell address
- **GIVEN** the first worksheet contains a typed date cell `t=d` without an `r` cell address
- **WHEN** the workbook is imported
- **THEN** the import is rejected before upload with an explanation and a suggestion to resave the file in Excel, rather than risk interpreting the date using the wrong epoch

#### Scenario: Ambiguous or invalid textual date
- **GIVEN** a start date is a four-digit numeric text or contains an invalid suffix
- **WHEN** it is imported and shown
- **THEN** the original value remains visible rather than an invented or truncated date

### Requirement: Display previously saved numeric start dates
The system SHALL show legacy numeric start dates as Excel 1900 dates in all project-passport entry points, without changing stored records. It SHALL use the same legacy interpretation regardless of browser timezone, and SHALL not apply the legacy numeric interpretation to unrelated fields.

#### Scenario: Legacy record shown in project list passport
- **GIVEN** the server returns startDate `46056` for a project
- **WHEN** the user opens the project's passport from the list
- **THEN** the start date is displayed as 03.02.2026 without writing to the server

#### Scenario: Legacy record shown in either ranking passport
- **GIVEN** the server returns startDate `46056` for a project in either top-five ranking
- **WHEN** the user opens its passport from the ranking
- **THEN** the start date is displayed as 03.02.2026

#### Scenario: Unknown numeric string
- **GIVEN** the stored start-date value is numeric but outside the explicitly supported Excel date range
- **WHEN** a passport is opened
- **THEN** it is not passed to JavaScript date parsing as a year and is not displayed as a fabricated date

#### Scenario: No data migration
- **GIVEN** old numeric start dates are present on the server
- **WHEN** the application displays their passports
- **THEN** no background import, migration, or database update is performed
