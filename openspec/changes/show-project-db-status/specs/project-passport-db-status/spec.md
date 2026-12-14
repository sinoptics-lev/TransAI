## ADDED Requirements

### Requirement: Show DB status in project passport
The system SHALL display the selected project's status from the DB workbook's column K (`Статус`), represented by `dbStatus`, in the main-data tab of every project passport, beside the efficiency category when screen width permits.

#### Scenario: Open passport from project list
- **GIVEN** a project has DB status `В работе`
- **WHEN** the user opens its passport from the project list
- **THEN** the main-data tab displays `Статус проекта` and `В работе`

#### Scenario: Open passport from top-five rankings
- **GIVEN** a project has DB status `Реализовано`
- **WHEN** the user opens its passport from either top-five ranking
- **THEN** the main-data tab displays `Статус проекта` and `Реализовано`

#### Scenario: Projects with identical names in top-five rankings
- **GIVEN** two projects have the same name but different identifiers and DB statuses
- **WHEN** the user opens either project's passport from a top-five ranking
- **THEN** the passport displays the selected project's data and DB status, identified by its identifier rather than its name

#### Scenario: Missing status
- **GIVEN** the selected project's DB status is absent or blank
- **WHEN** the user opens its passport from any supported entry point
- **THEN** the main-data tab displays `Не указан` and does not substitute the RM status

#### Scenario: Existing projects after reload
- **GIVEN** a project was loaded from the server with a saved DB status
- **WHEN** the user reloads the dashboard and opens its passport
- **THEN** the displayed status equals the saved DB status without requiring another workbook upload

#### Scenario: Narrow screen and long status
- **GIVEN** the DB status is long or the screen is narrow
- **WHEN** the user opens the passport
- **THEN** the full status remains readable without horizontal overflow.
