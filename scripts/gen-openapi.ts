import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildOpenApi, routeIndexMarkdown } from '../src/server/api/openapi';
import { ROUTES } from '../src/server/api/routes';

const dir = path.resolve(process.cwd(), 'docs');
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'openapi.json'), JSON.stringify(buildOpenApi(), null, 2) + '\n');
writeFileSync(
  path.join(dir, 'API-ROUTES.md'),
  `# فهرس مسارات الـ API\n\nيُولَّد تلقائياً من جدول المسارات (\`npm run openapi\`). الوصف الكامل للمدخلات في \`docs/openapi.json\` (OpenAPI 3.1).\n\n${routeIndexMarkdown()}`,
);
console.log(`OpenAPI: ${ROUTES.length} routes → docs/openapi.json, docs/API-ROUTES.md`);
