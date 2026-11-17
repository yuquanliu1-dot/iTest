/**
 * manage_environments: environment list/detail/upsert (objects included but plaintext credentials rejected; updating scalar fields goes through blocking confirmation) /set_secret (blocking confirmation) /delete (blocking confirmation) /probe (read-only desktop relay probe).
 * Plaintext credentials only flow through set_secret: the summary never echoes the value; both the tool return and stage events carry only masks.
 * findEnvironmentObject returns the raw row including ciphertext, solely for internal id location — it must never be serialized into any output.
 */
import { Type } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import * as svc from '../../../services/environments.service.js';
import { HttpError } from '../../../middleware/errorHandler.js';
import { resolveEnvironmentProjectId } from '../../../services/projectAccess.js';
import { db } from '../../../db/client.js';
import { environmentObjects } from '../../../db/schema.js';
import type { ToolExecutor } from '../../tools.js';
import type { SpaceToolsContext } from './context.js';
import { emitStage } from './stage.js';
import { diffText } from './diff.js';
import { requestConfirmation } from '../confirm.js';
import { st, type StLang } from '../../../i18n.js';
import { aiLangFrom } from '../../../agent/langDirective.js';

const Actions = z.object({
  action: z.enum(['list', 'get', 'upsert', 'set_secret', 'delete', 'probe']),
  environmentId: z.string().uuid().optional(),
  name: z.string().min(1).max(120).optional(),
  isDefault: z.boolean().optional(),
  objects: z.array(z.object({
    objectType: z.enum(['db', 'ssh', 'web', 'mobile', 'desktop']),
    label: z.string().max(120).optional(),
    payload: z.record(z.unknown()),
    isDefault: z.boolean().optional(),
  })).max(10).optional(),
  objectType: z.enum(['db', 'ssh', 'web', 'mobile', 'desktop']).optional(), // for set_secret
  label: z.string().max(120).optional(), // for set_secret (default 「默认」)
  value: z.string().min(1).max(8000).optional(), // set_secret plaintext (goes only into encryption, never into any output)
  objectId: z.string().uuid().optional(), // for probe
});

export function buildEnvironmentsTools(ctx: SpaceToolsContext): ToolExecutor[] {
  return [
    {
      name: 'manage_environments',
      description:
        '测试环境管理。action=list(项目环境全集,对象凭据已掩码)| get(environmentId)| upsert(新建或更新环境与对象字段:environmentId 缺省=新建需 name;objects 按 objectType+label 合并;payload 禁带 password/privateKey)| set_secret(environmentId+objectType+value,需用户确认,值不回显;设置访问凭据:db/ssh/web 的 password/privateKey,mobile/desktop 的 token)| delete(environmentId,需用户确认)| probe(objectId,只读探测:仅桌面端对象,返回 {ok,windows,error},连接失败也以 ok:false 返回而不报错)。 web 对象 payload:{"name":"backend"(可选,英文标识,用例可绑定),"scheme":"http|https","host":"1.2.3.4","port":8080(可选),"user":"admin"(可选,应用登录凭据用户名),"loginUrl":"/login"(可选,登录页相对或绝对路径,可空=计划检测页直接填表)}。db 对象 payload:{"host":"1.2.3.4","port":3306(可选,缺省按库型 postgres=5432/mysql=3306/gauss100=2888),"dbName":"app","user":"admin","dbType":"mysql"(必填,"postgres"|"mysql"|"gauss100")}。 Objects of type \'mobile\' describe a mobile device (payload: os \'ios\'|\'android\', deviceRef, optional remoteEndpoint for a remote device machine, optional token). Objects of type \'desktop\' describe a desktop machine reached through a token-authed CDP relay (payload: host, port, optional enabled, optional token). The object label is the reference key: cases bind a device by storing the label in mobile_service_ref / desktop_service_ref. 一个环境可有多个 web 服务(如前端+后端在不同主机),其中至多一个 isDefault;每个 web 服务可携带自己的应用登录凭据。',
      parameters: Type.Object({
        action: Type.Union([Type.Literal('list'), Type.Literal('get'), Type.Literal('upsert'), Type.Literal('set_secret'), Type.Literal('delete'), Type.Literal('probe')]),
        environmentId: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        isDefault: Type.Optional(Type.Boolean()),
        objects: Type.Optional(Type.Array(Type.Object({
          objectType: Type.Union([Type.Literal('db'), Type.Literal('ssh'), Type.Literal('web'), Type.Literal('mobile'), Type.Literal('desktop')]),
          label: Type.Optional(Type.String()),
          payload: Type.Record(Type.String(), Type.Unknown()),
          isDefault: Type.Optional(Type.Boolean()),
        }), { maxItems: 10 })),
        objectType: Type.Optional(Type.Union([Type.Literal('db'), Type.Literal('ssh'), Type.Literal('web'), Type.Literal('mobile'), Type.Literal('desktop')])),
        label: Type.Optional(Type.String()),
        value: Type.Optional(Type.String()),
        objectId: Type.Optional(Type.String()),
      }),
      promptGuidelines: [
        'db 对象 payload 常用字段:host/port/dbName/user/dbType;ssh 对象:host/sshPort/user/authType("key"|"password");web 对象可携带应用登录凭据:user/loginUrl(登录页地址,可空=计划检测页),密码用 set_secret 设置。',
        'db 对象的 dbType 必填,取值 "postgres"、"mysql" 或 "gauss100":漏了它系统会按 jdbc url 前缀猜库型,猜错就报成看不懂的连接错误。',
        'gauss100=GaussDB 100(华为 Zenith 私有协议):平台经内置 JDBC 桥访问,无需额外配置;dbName 填 schema(缺省=用户名),默认端口 2888;jdbc url 写 jdbc:zenith:@host:port(不带库名,schema 走 dbName)。',
        '凭据(db/ssh 的 password/privateKey、web 的 password)严禁放进 upsert 的 payload:先 upsert 其它字段,再单独调 set_secret(会请用户确认)。',
        'mobile/desktop 对象的 token 是明文输入:放进 upsert 的 payload 即可,服务端会加密成 payload.secret 存储,读取时只回掩码值。',
        'set_secret 的 value 是明文凭据,只会被加密保存,不会出现在任何输出里;用户拒绝即放弃。',
      ],
      execute: async (input) => {
        const lang: StLang = aiLangFrom(ctx.lang);
        let v: z.infer<typeof Actions>;
        try {
          v = Actions.parse(input);
        } catch (e) {
          if (e instanceof z.ZodError) {
            return { ok: false, error: `参数不合法:${e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}` };
          }
          throw e;
        }
        try {
          switch (v.action) {
            case 'list': {
              return { ok: true, data: JSON.stringify(await svc.listEnvironments(ctx.projectId), null, 2) };
            }
            case 'get': {
              if (!v.environmentId) return { ok: false, error: 'get 需要 environmentId' };
              const pid = await resolveEnvironmentProjectId(v.environmentId);
              if (pid !== ctx.projectId) return { ok: false, error: '环境不存在或不属于当前项目' };
              const detail = await svc.getEnvironment(v.environmentId);
              if (!detail) return { ok: false, error: '环境不存在或不属于当前项目' };
              return { ok: true, data: JSON.stringify(detail, null, 2) };
            }
            case 'upsert': {
              for (const o of v.objects ?? []) {
                if ('password' in o.payload || 'privateKey' in o.payload) {
                  return { ok: false, error: 'upsert 的 payload 不接受明文 password/privateKey:请先 upsert 对象的其它字段,再单独调 action=set_secret 设置凭据' };
                }
              }
              let envId: string;
              let upsertDiff: string | undefined;
              if (v.environmentId) {
                const pid = await resolveEnvironmentProjectId(v.environmentId);
                if (pid !== ctx.projectId) return { ok: false, error: '环境不存在或不属于当前项目' };
                const patch: { name?: string; isDefault?: boolean } = {};
                if (v.name !== undefined) patch.name = v.name;
                if (v.isDefault !== undefined) patch.isDefault = v.isDefault;
                if (Object.keys(patch).length > 0) {
                  // The update path goes through blocking confirmation: precompute the diff (old values vs synthesized new values) before suspending; the confirmation card and the actual execution share one copy of the data
                  const before = await svc.getEnvironment(v.environmentId);
                  upsertDiff = diffText(before ?? {}, { ...(before ?? {}), ...patch });
                  if (upsertDiff !== undefined) {
                    const approved = await requestConfirmation(
                      {
                        threadId: ctx.threadId, toolName: 'manage_environments', action: 'upsert',
                        summary: st(lang, 'env.updated', { name: before?.name ?? v.environmentId }), risk: 'update', diff: upsertDiff,
                      },
                      ctx.emit,
                    );
                    if (!approved) return { ok: false, error: '用户取消了该操作' };
                  }
                  await svc.updateEnvironment(v.environmentId, patch);
                }
                envId = v.environmentId;
              } else {
                if (!v.name) return { ok: false, error: 'upsert 新建环境需要 name' };
                envId = (await svc.createEnvironment(ctx.projectId, { name: v.name }, ctx.createdByUserId)).id;
              }
              for (const o of v.objects ?? []) await svc.upsertEnvironmentObject(envId, o);
              emitStage(ctx, { kind: 'environment', id: envId, action: 'upsert', diff: upsertDiff });
              return { ok: true, data: JSON.stringify(await svc.getEnvironment(envId), null, 2) };
            }
            case 'set_secret': {
              if (!v.environmentId || !v.objectType || !v.value) return { ok: false, error: 'set_secret 需要 environmentId、objectType 与 value' };
              const pid = await resolveEnvironmentProjectId(v.environmentId);
              if (pid !== ctx.projectId) return { ok: false, error: '环境不存在或不属于当前项目' };
              const env = await svc.getEnvironment(v.environmentId);
              const obj = await svc.findEnvironmentObject(v.environmentId, v.objectType, v.label);
              if (!obj) return { ok: false, error: `该环境还没有 ${v.objectType} 对象「${v.label ?? '默认'}」:先用 upsert 创建后再设置凭据` };
              const approved = await requestConfirmation(
                {
                  threadId: ctx.threadId, toolName: 'manage_environments', action: 'set_secret',
                  summary: st(lang, 'env.credentialsSet', { name: env?.name ?? v.environmentId, type: v.objectType, label: obj.label }),
                  risk: 'secret',
                },
                ctx.emit,
              );
              if (!approved) return { ok: false, error: '用户取消了该操作' };
              await svc.setEnvironmentObjectSecret(obj.id, v.value);
              emitStage(ctx, { kind: 'environment', id: v.environmentId, action: 'set_secret' });
              return { ok: true, data: '凭据已加密保存' };
            }
            case 'delete': {
              if (!v.environmentId) return { ok: false, error: 'delete 需要 environmentId' };
              const pid = await resolveEnvironmentProjectId(v.environmentId);
              if (pid !== ctx.projectId) return { ok: false, error: '环境不存在或不属于当前项目' };
              const env = await svc.getEnvironment(v.environmentId);
              const usage = await svc.environmentUsage(v.environmentId);
              const usageText = usage.caseCount + usage.planCount > 0
                ? st(lang, 'env.usageReferenced', { caseCount: usage.caseCount, planCount: usage.planCount })
                : st(lang, 'env.usageNone');
              const approved = await requestConfirmation(
                {
                  threadId: ctx.threadId, toolName: 'manage_environments', action: 'delete',
                  summary: st(lang, 'env.deleted', { name: env?.name ?? v.environmentId, usage: usageText }),
                  risk: 'delete',
                },
                ctx.emit,
              );
              if (!approved) return { ok: false, error: '用户取消了该操作' };
              await svc.deleteEnvironment(v.environmentId);
              emitStage(ctx, { kind: 'environment', id: v.environmentId, action: 'delete' });
              return { ok: true, data: `已删除环境「${env?.name ?? v.environmentId}」` };
            }
            case 'probe': {
              // Read-only: never goes through the staging queue; the probe result JSON is the tool's text content.
              if (!v.objectId) return { ok: false, error: 'probe 需要 objectId' };
              const row = (await db.select().from(environmentObjects).where(eq(environmentObjects.id, v.objectId)).limit(1))[0];
              if (!row) return { ok: false, error: '环境对象不存在或不属于当前项目' };
              const pid = await resolveEnvironmentProjectId(row.environmentId);
              if (pid !== ctx.projectId) return { ok: false, error: '环境对象不存在或不属于当前项目' };
              // Only desktop objects are probeable: non-desktop/disabled/corrupt-secret cases throw HttpError
              // and surface through the shared catch below. Connection failures ride the service's 200+ok:false convention.
              return { ok: true, data: JSON.stringify(await svc.probeEnvironmentObject(v.objectId), null, 2) };
            }
          }
        } catch (e) {
          if (e instanceof HttpError) return { ok: false, error: e.message };
          return { ok: false, error: `操作失败:${e instanceof Error ? e.message : String(e)}` };
        }
      },
    },
  ];
}
