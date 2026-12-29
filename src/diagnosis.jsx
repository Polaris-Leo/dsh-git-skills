import * as React from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives'

const sources = new Map([
  [
    'dsh-office',
    [
      '内置 Office 技能',
      '检查 DSH 自带的 office/SKILL.md 能否读取。若安装文件损坏，请用官方安装包修复 DSH。',
    ],
  ],
  [
    'filesystem',
    [
      '本地技能目录',
      '检查用户目录下的 .dsh/skills、.agents/skills 和自定义技能源，确认已配置的目录可读取、可监听。',
    ],
  ],
  [
    'git-skills',
    [
      'Git 技能管理器',
      '检查当前配置中 git-skills/state.json 的读取权限。若文件损坏，请备份后从正常备份恢复。',
    ],
  ],
  [
    'dsh-official-plugins',
    ['官方插件推荐', '打开「插件 → 已安装」，检查插件列表能否加载，处理加载失败的插件后重试。'],
  ],
  [
    'dsh-personalized-pages',
    ['个性化页面', '检查个性化页面插件能否启动，更新该插件或恢复最近一次可用的配置。'],
  ],
])

function remedy(code) {
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return '访问被拒绝。Windows 上请在对应文件或文件夹的「属性 → 安全」中核对当前账户的读取权限，并查看安全软件的拦截记录。'
    case 'EBUSY':
      return '资源被占用。关闭正在编辑或同步该文件的程序，再重试。'
    case 'ENOTDIR':
    case 'ENOENT':
      return '路径不存在或类型错误。核对目录设置、链接目标和外接盘是否可用。'
    case 'ELOOP':
      return '检查目录链接是否循环指向自身，改用实际目录。'
    case 'ENAMETOOLONG':
      return '缩短技能源的目录路径，避免过深的嵌套。'
    case 'EMFILE':
    case 'ENFILE':
    case 'ENOSPC':
      return '检查磁盘余量和文件监听资源，关闭多余的工作区并重新打开 DSH。'
    case 'ECONNRESET':
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'ETIMEDOUT':
      return '检查该技能源依赖的服务地址、网络和代理设置。Git 仓库已读取成功。'
  }
}

const states = {
  partial: '目录返回不完整',
  error: '读取失败',
  invalid: '目录格式异常',
  timeout: '复查超时',
  unknown: '未定位到具体技能源',
  limit: '还有技能源未检查',
}

function Issue({ issue }) {
  const { source, kind, code, hint } = issue
  const [title, action] = sources.get(source) ?? []
  const fallback = kind === 'unknown' || kind === 'limit'
  return (
    <div className="gs-issue">
      <div className="gs-line">
        {title && <strong>{title}</strong>}
        {source && <code>{source}</code>}
        <span>{states[kind]}</span>
        {code && <Tag tone="neutral">{code}</Tag>}
        {hint && <Tag className="gs-badge" tone="neutral">近期日志 · {hint}</Tag>}
      </div>
      {fallback ? (
        <div>
          等插件加载或更新结束后再核对。若仍未恢复，请在 DSH 日志中查找 skill provider、skill root 或 failed
          to watch，按提示检查对应插件和目录。
        </div>
      ) : (
        <>
          <div>
            {action || '在「插件 → 已安装」检查该技能源所属插件的状态和配置，更新到兼容当前 DSH 的版本。'}
          </div>
          {kind === 'timeout' && <div>本次复查未及时返回。请等服务启动完成后重试。</div>}
          {(code || hint) && (
            <div>
              {hint && '近期记录仅供排查。'}
              {remedy(code ?? hint)}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function Diagnosis({ issues, retry }) {
  return (
    <section className="gs-diagnosis" aria-label="技能源诊断" aria-live="polite">
      <div className="gs-line">
        <strong className="gs-fill">暂时只能预览，尚未完成同名检查</strong>
        {retry}
      </div>
      {(issues?.length ? issues : [{ kind: 'unknown' }]).map((issue, i) => (
        <Issue key={i} issue={issue} />
      ))}
      <div className="gs-desc">处理后点「重新核对」，无需重新拉取仓库。</div>
    </section>
  )
}
