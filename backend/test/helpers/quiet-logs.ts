import { Logger } from '@nestjs/common';

// The workers narrate every attempt, which drowns the test report.
// Run with TEST_LOGS=1 to see the narration when debugging a test.
if (!process.env.TEST_LOGS) Logger.overrideLogger(false);
