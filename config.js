import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CONFIG = {
  ROOT_DIR: __dirname,
  DATA_ROOT: path.join(__dirname, 'data', 'users'),
  BIN_DIR: path.join(__dirname, 'bin'),
  DEPLOY_LOG_PATH: path.join(__dirname, 'data', 'deploy.log'),

  // Tunnel & scheduler (5-hour hard rule; env override for tests)
  TUNNEL_TTL_MS: Number(process.env.TUNNEL_TTL_MS) > 0
    ? Number(process.env.TUNNEL_TTL_MS)
    : 5 * 60 * 60 * 1000,
  TUNNEL_WARNING_MS: 15 * 60 * 1000,
  SCHEDULER_INTERVAL_MS: Number(process.env.SCHEDULER_INTERVAL_MS) > 0
    ? Number(process.env.SCHEDULER_INTERVAL_MS)
    : 60 * 1000,
  TMP_MAX_AGE_MS: 60 * 60 * 1000,

  // Ports
  PORT_MIN: 20000,
  PORT_MAX: 29999,

  // Per-user limits
  MAX_ACTIVE_TUNNELS_PER_USER: 2,
  MAX_PROJECTS_PER_USER: 10,
  MAX_USER_STORAGE_BYTES: 300 * 1024 * 1024, // 300 MB
  MAX_DEPLOYS_PER_HOUR: 5,

  // Global limits
  MAX_GLOBAL_TUNNELS: 10,
  INSTALL_TIMEOUT_MS: 120 * 1000,
  HEALTH_CHECK_TIMEOUT_MS: 15 * 1000,
  TUNNEL_START_TIMEOUT_MS: 30 * 1000,

  // Zip / Unzip safety limits
  ZIP_MAX_UNCOMPRESSED_BYTES: 200 * 1024 * 1024, // 200 MB
  ZIP_MAX_ENTRIES: 5000,
  ZIP_MAX_SINGLE_FILE_BYTES: 50 * 1024 * 1024, // 50 MB
  ZIP_MAX_DEPTH: 20,
  WA_MAX_DOC_BYTES: 100 * 1024 * 1024, // 100 MB
  ZIP_EXCLUDE_DIRS: new Set(['node_modules', '.venv', 'venv', '__pycache__', '.git', '.pylibs']),

  // Agent loop limits
  AGENT_MAX_TOOL_STEPS: 16,
  MAX_FILE_READ_CHARS: 24_000,
  MAX_FILE_LIST_ENTRIES: 200,
  MAX_SLUG_LENGTH: 24
};

export default CONFIG;
