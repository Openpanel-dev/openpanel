// Import before anything that loads `@openpanel/redis`. The suites share Redis
// db 0 with a locally running worker, which flushes every buffer each 10
// seconds into its own database. A test that looks at its rows for longer than
// that needs a db no worker reads.
import { TEST_REDIS_URL } from '../../../test/databases';

const DATABASE_WITHOUT_WORKER = 15;

process.env.REDIS_URL = `${TEST_REDIS_URL}/${DATABASE_WITHOUT_WORKER}`;
