import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PERMISSIONS, ROLE_PRESETS } from '../src/server/rbac/catalog';
import { SETTING_DEFS } from '../src/server/settings/registry';

/** Generates the reference tables that must never drift from the code: docs/RBAC.md and docs/SETTINGS.md (`npm run docs`). */
const dir = path.resolve(process.cwd(), 'docs');
mkdirSync(dir, { recursive: true });
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

// ─────────────────────────── RBAC ───────────────────────────
const modules = [...new Set(PERMISSIONS.map((p) => p.module))];
const roleCols = ROLE_PRESETS.map((r) => r.key);
let rbac = `# الصلاحيات والأدوار (RBAC)

> هذا الملف مُولَّد من \`src/server/rbac/catalog.ts\` بالأمر \`npm run docs\` — لا يُعدَّل يدوياً.
> الأدوار أدناه **قوالب افتراضية** يُنشئها \`npm run db:seed\`؛ يمكن للمدير تعديلها وإنشاء أدوار جديدة من «الفريق والصلاحيات» دون تعديل الكود.

## المبادئ

- **المنع افتراضياً:** كل مسار API يعلن الصلاحية المطلوبة صراحةً؛ غياب الصلاحية = 403. الاختبار \`tests/api.core.test.ts\` يفشل إن وُجد مسار بلا إعلان أو مسار قراءة مفتوح غير مُراجَع.
- **الصلاحية وحدها لا تكفي:** كل استعلام يطبّق أيضاً *نطاق الرؤية*: المبيعات ترى الطلبات المسندة إليها فقط (\`orders.view_assigned\`)، والمندوب يرى توصيلاته فقط، وموظف المستودع يرى المستودعات المسندة إليه (نطاق مستودعات/شحنات على مستوى الموظف). المحاولة عبر API مباشرة لسجل خارج النطاق تُعيد **404** لا 403 كي لا يُكشف وجوده (حماية IDOR).
- **استثناءات فردية:** يمكن منح/منع صلاحية لموظف بعينه فوق أدوار؛ **المنع يغلب السماح**.
- **لا تصعيد صلاحيات:** لا يستطيع موظف منح غيره صلاحية لا يملكها هو، ولا تعديل دور يتجاوز صلاحياته. آخر مدير لا يمكن تعطيله ولا سحب دور الإدارة منه.
- **سريان فوري:** تعديل دور الموظف أو تعطيله أو تغيير كلمة مروره ينهي جلساته الحالية.
- **الصلاحيات الحساسة** (موسومة ⚠ أدناه) تُنبَّه عند منحها في شاشة الأدوار؛ والعمليات التي تنفّذها (اعتماد، عكس، إعادة فتح، تعديل سياسة…) تُسجَّل في سجل العمليات بالفاعل والوقت والقيم قبل/بعد، ويُطلب سبب مكتوب حيث تنص السياسة على ذلك.
- **المندوب لا يرى الأرباح ولا التكاليف** (مُختبَر على مستوى الـAPI: حقول التكلفة والربح تُعاد \`null\` من الخادم لمن لا يملك \`orders.view_costs\` / \`orders.view_profit\` — لا تُخفى في الواجهة فقط).
- **ملاحظة تشغيلية:** صلاحية \`audit.view\` تكشف القيم قبل/بعد في سجل العمليات (قد تتضمن مبالغ وتكاليف). امنحها للإدارة والمراجعين فقط.
- التفويض يُفرض في الخادم دائماً؛ إخفاء عناصر الواجهة تحسين استخدام لا حدّ أمان.

## القوالب الافتراضية للأدوار

| الدور | الوصف | عدد الصلاحيات |
|---|---|---:|
${ROLE_PRESETS.map((r) => `| \`${r.key}\` — ${r.name} | ${cell(r.description)} | ${r.permissions.length} |`).join('\n')}

## مصفوفة الصلاحيات

✔ = يملكها القالب الافتراضي للدور. ⚠ = صلاحية حساسة.

`;
for (const m of modules) {
  rbac += `### ${m}\n\n| الصلاحية | الوصف | ${roleCols.join(' | ')} |\n|---|---|${roleCols.map(() => ':-:').join('|')}|\n`;
  for (const p of PERMISSIONS.filter((x) => x.module === m)) {
    rbac += `| \`${p.key}\`${p.sensitive ? ' ⚠' : ''} | ${cell(p.label)} | ${ROLE_PRESETS.map((r) => (r.permissions.includes(p.key) ? '✔' : '')).join(' | ')} |\n`;
  }
  rbac += '\n';
}
writeFileSync(path.join(dir, 'RBAC.md'), rbac);

// ─────────────────────────── SETTINGS ───────────────────────────
const groups = [...new Set(SETTING_DEFS.map((s) => s.group))];
let st = `# الإعدادات والسياسات القابلة للتعديل

> مُولَّد من \`src/server/settings/registry.ts\` بالأمر \`npm run docs\`. كل ما يلي يُعدَّل من **الإعدادات ← السياسات والإعدادات** (صلاحية \`settings.manage\`) دون تعديل الكود ودون إعادة نشر.
> كل تعديل يُتحقَّق من نوعه وحدوده، ويُسجَّل القديم والجديد ومن عدّل ومتى في سجل العمليات. الإعدادات الحساسة تتطلب سبباً مكتوباً (⚠).
> التعديل يسري على العمليات **الجديدة** فقط ولا يُعيد تقييم عمليات سبق تسجيلها (أسعار الصرف تُثبَّت وقت العملية).

الإجمالي: ${SETTING_DEFS.length} إعداداً في ${groups.length} مجموعات.

`;
for (const g of groups) {
  st += `## ${g}\n\n| المفتاح | الاسم | النوع | الافتراضي | ملاحظات |\n|---|---|---|---|---|\n`;
  for (const s of SETTING_DEFS.filter((x) => x.group === g)) {
    const dv = JSON.stringify(s.default);
    st += `| \`${s.key}\`${s.sensitive ? ' ⚠' : ''} | ${cell(s.label)} | ${s.type}${s.options ? ` (${s.options.join(' / ')})` : ''} | \`${cell(dv.length > 90 ? dv.slice(0, 87) + '…' : dv)}\` | ${cell(s.description ?? '')} |\n`;
  }
  st += '\n';
}
writeFileSync(path.join(dir, 'SETTINGS.md'), st);
console.log(`docs: RBAC.md (${PERMISSIONS.length} permissions, ${ROLE_PRESETS.length} roles), SETTINGS.md (${SETTING_DEFS.length} settings)`);
