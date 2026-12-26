/**
 * Job metadata for tracking and retry logic
 */
export interface JobMetadata {
  /** Unique job identifier */
  job_id: string;
  /** Current attempt number (1-indexed) */
  attempt: number;
  /** Maximum number of retry attempts */
  max_attempts: number;
  /** Backoff strategy for retries */
  backoff: {
    type: 'fixed' | 'exponential';
    delay: number;
    max_delay?: number;
  };
  /** Last error message if job failed */
  last_error?: string;
  /** Correlation ID for tracing across services */
  correlation_id: string;
  /** Job creation timestamp */
  created_at: string;
  /** Job started timestamp */
  started_at?: string;
  /** Job completed timestamp */
  completed_at?: string;
}

/**
 * Base job data interface
 */
export interface JobData<T = unknown> {
  /** Job type identifier */
  type: string;
  /** Job payload */
  payload: T;
  /** Job metadata */
  metadata: Omit<JobMetadata, 'attempt' | 'last_error' | 'started_at' | 'completed_at'>;
}

/**
 * Job result interface
 */
export interface JobResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  /** Set when the job was deliberately not run, with the reason; `success` is then still true. */
  skipped?: string;
  processed_at: string;
  duration_ms: number;
}

/**
 * Worker health status
 */
export interface WorkerHealthStatus {
  worker_id: string;
  status: 'running' | 'paused' | 'stalled' | 'error';
  is_running: boolean;
  queue_name: string;
  jobs_completed: number;
  jobs_failed: number;
  jobs_processed: number;
  last_job_at?: string;
  uptime_seconds: number;
  error?: string;
}

/**
 * Queue metrics
 */
export interface QueueMetrics {
  queue_name: string;
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: boolean;
  total_jobs: number;
  dead_letter_count: number;
}

/**
 * Processing statistics
 */
export interface ProcessingStats {
  total_processed: number;
  total_completed: number;
  total_failed: number;
  success_rate: number;
  avg_processing_time_ms: number;
  throughput_per_minute: number;
  errors_last_hour: number;
}
