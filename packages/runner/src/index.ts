import { EXIT_CONFIG, EXIT_FAILED, EXIT_INFRA, EXIT_OK, EXIT_STOPPED } from './exit-codes.js';

export {
  BudgetConfigError,
  DEFAULT_BUDGETS,
  MAX_TIMER_MS,
  RunBudget,
  RunBudgetExhaustedError,
  TestAbortedError,
  TestIdReusedError,
  resolveTestBudget,
  systemClock,
  validateRunBudgetConfig,
  type AbortReason,
  type BudgetAbortScope,
  type BudgetValues,
  type Budgets,
  type Clock,
  type EffectiveBudget,
  type RunBudgetConfig,
  type RunBudgetOptions,
  type TestBudget,
  type TestBudgetSpec,
} from './budget.js';
export {
  formatBudgetSummary,
  formatDuration,
  formatUsd,
  formatUsdAgainst,
  runBudgetReport,
  testBudgetReport,
  type BudgetUsage,
  type NotStartedTest,
  type RunBudgetReport,
  type Spender,
  type StepBudgetEntry,
  type TeardownBudgetEntry,
  type TestBudgetReport,
} from './budget-report.js';
export {
  DEFAULT_MAX_ROWS,
  JUNIT_FILE,
  NOT_FINISHED_TYPE,
  PLATFORM_SKIP_TYPE,
  SUMMARY_FILE,
  SUMMARY_JSON_FILE,
  errorType,
  failureType,
  junitXml,
  runSummaryJson,
  runSummaryMarkdown,
  startReports,
  writeReports,
  writeSummaryJson,
  type ReportNotFinished,
  type ReportFlow,
  type ReportNotStarted,
  type ReportOptions,
  type ReportRun,
  type ReportSkipped,
  type ReportSuite,
  type ReportTest,
  type RunSummaryJson,
  type RunSummaryJsonCache,
  type RunSummaryJsonProblem,
  type RunSummaryJsonTest,
} from './reports.js';
export { RunSummary, SUMMARY_SCHEMA_FILE, SUMMARY_SCHEMA_ID, SUMMARY_SCHEMA_VERSION, summaryJsonSchema, summaryJsonSchemaText } from './summary-schema.js';
export {
  CLI_ERROR_SCHEMA_FILE,
  CLI_OUTPUT_SCHEMAS,
  CliErrorDocument,
  RUN_PLAN_SCHEMA_FILE,
  RUN_PLAN_SCHEMA_VERSION,
  RUN_RESULT_SCHEMA_FILE,
  RUN_RESULT_SCHEMA_VERSION,
  RunPlanDocument,
  RunResult,
  cliOutputJsonSchema,
  cliOutputSchemaTexts,
  type RunPlanJson,
  type RunPlanTest,
  type RunResultJson,
  type RunResultNotPassed,
  type RunResultProblem,
} from './cli-output-schema.js';
export {
  CLI_ERROR_SCHEMA_VERSION,
  ERROR_CODES,
  ERROR_CODE_NAMES,
  codedError,
  errorCodeEntry,
  errorDocument,
  loaderError,
  loaderErrorCode,
  type CliErrorDocument as CliErrorDocumentJson,
  type CodedError,
  type ErrorCode,
  type ErrorCodeEntry,
  type LoadStage,
} from './error-codes.js';
export { MAX_RESULT_MESSAGE, emptyRunResult, resultProblem, runResultJson, shownPath, type RunResultOptions, type RunResultSource } from './run-result.js';
export { dryRunFromOptions, emptyRunPlan, type DryRunResult } from './dry-run.js';
export {
  DEFAULT_GRACE_MS,
  DEFAULT_TEARDOWN_TIMEOUT_MS,
  NETWORK_FINISH_TIMEOUT_MS,
  SinkError,
  expectedText,
  runTest,
  type ArtifactSink,
  type AssertionRecord,
  type NetworkCaptureHook,
  type NetworkCaptureSession,
  type LlmHooks,
  type NetworkRequestSummary,
  type NetworkSummary,
  type RoleDevice,
  type RunTestInput,
  type SinkFinish,
  type StepPhase,
  type StepRecord,
  type TeardownResult,
  type TestBudgetScope,
  type TestEvent,
  type TestResult,
  type TestResultReason,
} from './run-test.js';
export {
  DEFAULT_ASSERTION_TIMEOUT_MS,
  assertionDiff,
  createAssertionRunner,
  createTextReader,
  defaultAssertionRunner,
  type AssertionContext,
  type AssertionDiff,
  type AssertionOutcome,
  type AssertionRunner,
  type AssertionRunnerOptions,
  type TextReader,
  type TextReading,
} from './assertion-runner.js';
export { MemoryError, TestMemory } from './memory.js';
export { addTiming, formatTimings, mergeTimings, TIMING_PHASES, type PhaseTiming, type PhaseTimings } from './timings.js';

export type Outcome = 'passed' | 'failed' | 'flaky' | 'error' | 'skipped';

export {
  EXIT_CONFIG,
  EXIT_FAILED,
  EXIT_INFRA,
  EXIT_OK,
  EXIT_STOPPED,
  exitCodeFor,
  outcomeFor,
  problemCode,
  problemExitCode,
  worseExit,
  type RunOutcome,
  testExitCode,
  type ExitCode,
  type ExitOptions,
  type ExitRun,
  type ExitTest,
  type RunProblem,
  type RunProblemKind,
} from './exit-codes.js';
export {
  MAX_PROGRESS_MESSAGE,
  attemptStartedLine,
  oneLine,
  progressReporter,
  runStartedLine,
  testFinishedLine,
  type AttemptStarted,
  type ProgressOutput,
  type ProgressReporter,
  type RunProgress,
  type TestFinished,
} from './progress.js';
export { MAX_DEBUG_LINE, debugCallLine, debugEventLine, debugLine, stepPhase, tracedRunner, type DebugLog } from './debug.js';
export { LastFailedError, didNotPass, readLastFailed, type LastFailed, type LastFailedTest } from './last-failed.js';
export {
  DeviceSetupError,
  LIVE_SUMMARY_INTERVAL_MS,
  needsDeviceReset,
  openRunBudget,
  runSuite,
  type DriverLease,
  type ReleaseOutcome,
  type RunSuiteInput,
  type RunSuiteResult,
  type SuiteTestOptions,
  type TestDevice,
} from './run-suite.js';
export {
  DEFAULT_CACHE_WRITE_TIMEOUT_MS,
  canonicalJson,
  cacheStepText,
  healEntry,
  recordPassedTest,
  recordScope,
  writeTestCache,
  type CacheMode,
  type HealEntryInput,
  type RecordInput,
  type RecordedStep,
  type TestCacheOptions,
  type TestCacheWrite,
} from './recorder.js';
export { replayStep, type ReplayStepInput, type ReplayStepOutcome } from './replayer.js';
export {
  ALLOW_NAMES,
  allowPolicy,
  loadAllowConfig,
  mergeAllow,
  parseAllow,
  type AllowConfig,
  type LoadAllowConfigOptions,
  type AllowName,
  type AllowPolicy,
} from './allow.js';
export {
  MAX_SHARDS,
  deviceCheck,
  deviceNeeds,
  reportLines,
  resolveRun,
  runFromOptions,
  type DeviceCheck,
  type DeviceNeed,
  type ListedDevices,
  type ResolveOptions,
  type ResolvedRun,
  type RunFromOptions,
  type RunFromOptionsDeps,
  type RunFromOptionsResult,
  type RunObserver,
  type TextOutput,
} from './run-from-options.js';
export {
  OTHER_CONFIG_SECTIONS,
  defaultUserConfigPath,
  gitRootOf,
  insideWorkspace,
  loadModelsConfig,
  type LoadModelsConfigOptions,
  type ModelsConfigSource,
  type ModelsConfigSourceKind,
  type WorkspaceFrom,
} from './models-config.js';
export { EVENTS_FILE, jsonlSink, type JsonlSinkOptions } from './sink.js';
export {
  DOCTOR_COMMAND_TIMEOUT_MS,
  DOCTOR_DEADLINE_MS,
  DOCTOR_SCHEMA_VERSION,
  MIN_NODE_VERSION,
  MIN_XCODE_MAJOR,
  runDoctor,
  type DoctorCheck,
  type DoctorOptions,
  type DoctorReport,
  type DoctorStatus,
} from './doctor.js';
export { hashAppBuild } from './app-hash.js';
export { AppInstallError, appInstaller, versionLabel, type AppInstaller, type AppInstallerOptions } from './app-install.js';
export {
  DEFAULT_RECORDING_STOP_TIMEOUT_MS, DEFAULT_RECORDING_TIMEOUT_MS, SECRET_TEST_NOT_RECORDED, SINK_KEEPS_NO_VIDEO, VIDEO_FILE, VIDEO_PART_FILE, startRecordings, usesSecrets, videoFileName, videoPartFileName,
  type RecordingEvent, type RecordingOptions, type RecordingTarget, type Recordings, type VideoEvent,
} from './video.js';
/** The file-backed replay cache, for callers that wire `cache` without depending on @apollo-run/replay. */
export { FileReplayCache, type FileCacheOptions, type ReplayCache } from '@apollo-run/replay';

/** Exit codes: 0 all passed (flaky counts as passed unless --strict), 1 any failed, 2 usage or config error, 3 infrastructure error, 4 stopped. See exit-codes.ts. */
export const EXIT = { ok: EXIT_OK, failed: EXIT_FAILED, config: EXIT_CONFIG, infra: EXIT_INFRA, stopped: EXIT_STOPPED } as const;
export { loadUserLimits, lowerOf, MAX_CONCURRENT_RUNS, MAX_CONFIG_RUN_COST_USD, MAX_CONFIG_SERVER_COST_USD, type LoadedUserLimits, type UserLimits } from './limits.js';
export { appIdOfBuild, withBuildAppIds } from './build-app-ids.js';
