# Add Input Validation

## Step 1: Create validation module
Create a new `src/validation.ts` module with schema validation functions for all user-facing inputs.

## Step 2: Integrate validation into API handlers
Update each API handler in `src/handlers/` to call the appropriate validation function before processing the request.

## Step 3: Add validation error tests
Write unit tests for the validation module covering edge cases: empty strings, missing fields, invalid types, and boundary values.
