import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { openPi } from '../../apps/host/src/adapters/pi-events.ts';

const core = new URL('./node_modules/@earendil-works/pi-coding-agent/dist/core/', import.meta.url);
const types = ts.createSourceFile('types.d.ts', readFileSync(new URL('extensions/types.d.ts', core), 'utf8'), ts.ScriptTarget.Latest, true);
const interfaces = new Map(types.statements.filter(ts.isInterfaceDeclaration).map(d => [d.name.text, d.members]));
const names = name => [...new Set(interfaces.get(name).map(m => m.name.text))];
const events = interfaces.get('ExtensionAPI').filter(m => m.name.text === 'on').map(m => m.parameters[0].type.literal.text);
const manager = readFileSync(new URL('session-manager.d.ts',core),'utf8').match(/export type ReadonlySessionManager = Pick<SessionManager, ([^;]+)>;/)[1].split('|').map(x => JSON.parse(x.trim()));
let api, ctx;
const instance = await openPi([pi => { api = pi; pi.on('session_start', (_,context) => { ctx = context; }); }], [], 'test', process.cwd());
await instance.close();
const docs = readFileSync(new URL('../../docs/PI-COMPAT.md',import.meta.url),'utf8');
function check(label, keys, obj, unsupported = '') {
  const missing = keys.filter(k => !(k in obj));
  assert.deepEqual(missing.sort(), unsupported.split(' ').filter(Boolean).sort(), label);
  for (const key of keys) assert.ok(docs.includes('`'+key+'`'), '清单缺少 '+key);
  console.log(`${label} ${keys.length - missing.length}/${keys.length}`);
}
check('ExtensionAPI',names('ExtensionAPI'),api);
check('ExtensionContext',names('ExtensionContext'),ctx,'shutdown compact');
check('ExtensionCommandContext',names('ExtensionCommandContext'),ctx,'fork navigateTree');
check('ReadonlySessionManager',manager,ctx.sessionManager);
check('ExtensionUIContext',names('ExtensionUIContext'),ctx.ui,'onTerminalInput setWorkingVisible setWorkingIndicator setHiddenThinkingLabel setFooter setHeader setTitle custom addAutocompleteProvider setEditorComponent getEditorComponent theme getAllThemes getTheme setTheme getToolsExpanded setToolsExpanded');
const wired = 'resources_discover session_start session_info_changed session_before_switch session_shutdown context before_provider_request after_provider_response before_agent_start agent_start agent_end turn_start turn_end message_start message_update message_end tool_execution_start tool_execution_update tool_execution_end model_select thinking_level_select tool_call tool_result input';
check('事件映射清单',events,Object.fromEntries(wired.split(' ').map(k=>[k,true])),'project_trust session_before_fork session_before_compact session_compact session_before_tree session_tree user_bash');
