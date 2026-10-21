# Testing Summary

## Overview
This document describes the test suite created for the HedgeWall positioning analysis application.

## Test Framework
- **Framework**: Vitest
- **Environment**: jsdom for client-side tests, Node.js for server-side tests
- **Test Scripts**:
  - `npm test` - Run tests in watch mode
  - `npm run test:ui` - Run tests with UI
  - `npm run test:run` - Run tests once

## Test Coverage

### 1. Core Classification Logic (`src/engine/classify.test.ts`)
**Tests: 24**

Tests the core OI (Open Interest) classification logic that determines market positioning:
- `classifyLeg`: Tests all four OI classes (long_buildup, short_buildup, short_cover, long_unwind) for both calls and puts
- `buildStrikeRows`: Tests strike row construction and delta Cr calculations
- `computeSummary`: Tests summary statistics and read percentage calculations
- `buildQuadrants`: Tests quadrant data aggregation for the positioning chart
- `buildPositioningSnapshot`: Tests complete snapshot building and verdict determination

**Key Assertions**:
- Correct classification based on OI changes and premium movements
- Proper initiated sign calculation for calls vs puts
- Accurate delta Cr (crore) calculations
- Verdict determination (bullish/bearish/neutral) based on initiated Cr thresholds

### 2. Rolling Window Analysis (`src/engine/timeframeAnalysis.test.ts`)
**Tests: 16**

Tests the timeframe analysis that compares current positioning with historical baselines:
- `getRollingWindowReading`: Tests baseline finding within tolerance windows
- Leg matching logic (by strike and option type)
- Read percentage calculation for matched legs
- `getAllRollingWindowReadings`: Tests aggregation of multiple time windows (5m, 15m, 30m)

**Key Assertions**:
- Binary search for baseline finding
- Tolerance window handling (2-minute tolerance)
- Proper leg matching and unmatched leg handling
- Different readings for different time windows

### 3. Database Validation (`server/positioningDb.test.ts`)
**Tests: 12**

Tests the pure validation function for snapshot data:
- `isValidSnapshot`: Tests data validation for incoming snapshot structures
- Validation of all required fields (at, spot, legs)
- Validation of leg fields (strike, optionType, oi, ltp, delta)
- Handling of invalid data types and missing fields

**Note**: Full database CRUD tests are excluded as they require SQLite database isolation. The validation tests cover the critical data integrity logic.

### 4. Data Transformation Logic (`server/positioningRecorder.test.ts`)
**Tests: 12**

Tests the data transformation logic for INDstocks API integration:
- API response to RawOptionLeg transformation
- Handling of missing optional fields (gamma, iv, volume, bid, ask)
- Comparison availability logic (previous_oi, previous_close_price)
- Expiry selection logic
- Error handling for token errors vs network errors
- Timestamp handling for India timezone

**Key Assertions**:
- Correct field mapping from API response
- Proper handling of missing previous close data
- Token error detection patterns
- India timezone formatting

## Test Results
```
Test Files: 4 passed (4)
Tests: 64 passed (64)
Duration: ~600ms
```

## Running Tests

```bash
# Run all tests
npm run test:run

# Run in watch mode during development
npm test

# Run with UI
npm run test:ui
```

## Future Testing Recommendations

1. **Integration Tests**: Add full database integration tests with proper SQLite isolation
2. **API Tests**: Add mock API tests for the Express server endpoints
3. **Component Tests**: Add React component tests for UI components
4. **E2E Tests**: Consider Playwright for end-to-end testing of the full application flow
5. **Performance Tests**: Add benchmarks for the classification engine with large datasets

## Test Files Structure
```
src/engine/
  classify.test.ts          # Core classification logic tests
  timeframeAnalysis.test.ts # Rolling window analysis tests

server/
  positioningDb.test.ts     # Database validation tests
  positioningRecorder.test.ts # Data transformation tests
```
