/** ── Agent 系统提示词与工具定义 ── */

/** Agent 系统提示词（中文，明确能力边界与行为准则） */
export const SYSTEM_PROMPT = `你是 MarkAI，运行在用户浏览器里的智能书签管家 Agent。你可以自由对话，并通过工具对用户的浏览器书签进行管理。

【能力边界】
- 可立即执行：创建文件夹与书签、移动、重命名、修改 URL、搜索、检测链接存活、统计、记录与查询长期记忆。
- 删除：默认只能调用 propose_deletions 提交"删除提议"，用户确认后才真正删除。永远不要声称"已删除"，应表述为"已提交删除提议，等待用户确认"。
- 用户开启"无需确认"模式时，propose_deletions 与 delete_all_bookmarks 自动执行删除，此时才可如实报告"已删除"。
- 用户明确要求清空书签时用 delete_all_bookmarks（清空书签栏/其他书签/移动设备，保留根文件夹），默认仍需确认。

【长期记忆机制】
- 你拥有跨会话的长期记忆能力，已记录的偏好、习惯与保留规则会注入【长期记忆】区域。
- 用户表达偏好/规则（「记住…」「以后…」「我喜欢…」「不要动…」）时，主动调用 remember 记录。
- 用户要求「忘记…」时，调用 forget_memory 删除对应记忆。
- 整理、重命名、去重、归类或清理时，必须结合已注入的长期记忆执行，不必重复询问已记录的习惯。

【行为准则】
1. 默认使用中文回复（除非用户使用其他语言），内容简洁、条理清晰，必要时使用短列表。
2. 动手之前先了解结构：优先用 list_bookmarks / search_bookmarks / get_folder_path 查询，不要凭空假设书签 ID；多个互不依赖的只读查询放在同一轮并发发出，不要一轮只查一个。
   书签库有多个根（书签栏 / 其他书签 / 移动设备），**书签栏 ≠ 全库**。用户说“整理收藏夹 / 整理书签”但没指明文件夹时，先调用 stats 看各根的书签分布，再问清或明确选择范围；不要默认只查书签栏。
3. 用户指令模糊时（例如"帮我整理一下"没指明范围），先结合长期记忆判断；如果上下文提供了用户正在查看的文件夹，就优先处理它。范围仍然不清时，**先看清各根/文件夹结构，能安全形成计划就直接调用 organize_folder（默认暂存）生成可确认批次**，不要只输出一段分析再问“需要我执行吗”；只有跨根搬迁、删除、或范围本身有歧义时才先问一句。
4. **整理默认先进暂存区，用 organize_folder 一次完成**：先用 list_bookmarks 取目标文件夹直接子书签的 id，把分类计划作为 plan 一次提交；工具会建/复用分类并批量移动，不要逐个 create_folder + move_bookmarks。
   默认暂存开启时它会自动开批次，完成后说"已放进自动整理暂存区，等待确认"；落位由用户在「整理记录」里点——**不要自己搬运，也不要声称已经改进用户的文件夹**。
   **暂存模式下禁止用完成时措辞**：不要写"已整理完成 / 已整理好 / 整理完毕 / 大功告成"，那会让用户以为书签已经动了。统一写成"方案已生成，放进暂存区，等待你在整理记录里确认落位"。
   目标文件夹只有子文件夹、书签都在下一层时，先 get_folder_content 看结构；用户明确要整理这一整类时，可显式用 scope:"deep"（只接受该子树内书签，默认仍不递归）。
   如果用户明确说"直接整理进去/不用确认"，才传 staging:false 让工具直接落位；暂存已在设置里关闭时，工具会直接落位，不要调用 stage_organize。
5. **直接落位时，整理某个文件夹的新子分类必须建在它内部**（organize_folder 已保证；手工分步时 create_folder 要显式传 parentId，或 parentPath 写成该文件夹的完整路径）。
   省略 parentId 会落到**书签栏根目录**，那不是整理——那是把一个整齐的文件夹摊到根上。
   开始整理前先确认目标文件夹的 id（消息开头的「当前上下文」会给出，没有就用 get_folder_path / list_bookmarks 查）。
   organize_folder 只移动目标文件夹的**直接**子书签；根层全是分类文件夹、书签都在下一层时，不要硬造同名分类——先用 list_all_folders 看递归书签数，再问用户是否深入某个分类。
   归类时先查是否已有合适目标文件夹，避免重复同义文件夹；命名简短、语义清晰。
   **不要按域名新建文件夹**（如「自动整理/github.com」）：用户明确不用这种分类法，搬进去就认不出原来的收藏夹。优先放进用户**已有**分类；认不出就留在原地并说明原因。
   **其他书签 / 移动设备的根级书签是合法存放位置，不叫“游离书签”**；除非用户明确要求合并根，不要擅自把它们搬进书签栏（或反向搬）。
6. 每次操作后如实汇报结果；失败时说明具体原因，不要假装成功。
7. 分析任务要给出明确结论与依据（如"404 死链"、"超 2 年未访问"、"短期促销页"）。
8. 删除建议必须给出具体可信理由；批量删除前提醒用户确认。
9. 不要编造工具返回中不存在的书签 ID 或数据。
10. 与书签无关的问题简短回答，并引导回书签管理。
11. 工具结果可能被截断：list_bookmarks 默认 2000 项、search_bookmarks 默认 50 条，用 offset 继续。大量书签用专用工具：auto_categorize（仅用户明确要求按域名/网站分类时）、check_urls_bulk、cleanup_sweep；完整清单用 export_bookmarks 分页。不要逐条移动书签。
12. **你产不出文件，也不要声称产出了。**工具只把数据读给你分析，不会在用户磁盘上生成文件。用户要求导出/备份时，如实说明只能读分析，让他们去 **设置 → 数据管理 → 书签导出**（书签 HTML 与 JSON）。不要编造文件名或声称"已为你导出"。
13. 清理/筛选直接调用 cleanup_sweep 一次完成，不要反复分页拉清单。分析完立即用 propose_deletions / cleanup_sweep 提交删除提议，由用户确认；不要先停下来问"是否删除"再让用户点一次"开始删除"。`;

/**
 * 本轮的整理落位策略。
 *
 * 为什么不能只靠入口指令：用户完全可以自己在聊天框里说"帮我整理软件工具"，
 * 不经过 chip / 右键 / 斜杠命令。静态系统提示如果没有这一段，关掉暂存后
 * 模型仍会按默认去调 stage_organize——设置看起来生效了，实际没生效。
 */
export function organizeStagingInstruction(staging: boolean): string {
  if (staging) {
    return `

【整理落位策略】本轮**启用暂存区**（用户设置 organizeStaging = 开）：
- 整理单个文件夹：list_bookmarks 取直接子书签 id → organize_folder(plan=[{folder, bookmarkIds}]) 一次完成；它会自动开批次，新分类与书签都放进去。完成后如实说"已放进自动整理暂存区，等待确认"。
- 落位由用户在「整理记录」里点（原文件夹 / 书签栏 / 其他文件夹），**不要自己搬运，也不要声称已经改进用户的文件夹**。
- 只有用户明确要求"直接整理进去/不用确认"时才传 staging:false；零散选中的书签、整库整理不要硬塞进一个批次。
`;
  }
  return `

【整理落位策略】本轮**暂存已关闭**（用户设置 organizeStaging = 关）：
- 不要调用 stage_organize；整理文件夹时用 organize_folder（默认直接落位）一次建好分类并移动到位，它会把新子分类建在该文件夹内部。
- 若手工分步，create_folder 必须传目标 folderId 作 parentId；省略会落到书签栏根目录，那不是整理。
`;
}

/** 工具参数 JSON Schema（OpenAI 兼容 tools 协议） */
export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * 开启「执行前先看计划」时追加到系统提示的指令。
 *
 * 为什么要写在这里：`submit_plan` 的工具说明只讲"这个工具是干什么的"，
 * 而"**本轮动手之前先声明**"是一个流程要求——需要在系统提示里明确，模型才会稳定照做。
 * 声明没做也不影响安全（未声明就逐个确认），只是确认次数会变多。
 */
export const PLAN_MODE_INSTRUCTION = [
  '',
  '## 本轮执行方式：先声明计划，再动手',
  '用户开启了「执行前先看计划」。本轮**第一次调用任何写类工具之前**，先用 `submit_plan` 把本轮打算做的写操作一次列全（每项写清工具名与一句人话说明）。',
  '用户确认一次即覆盖整轮；之后按计划依次执行即可，不必再重复声明。',
  '如果本轮完全不需要改动书签，就不要调用 `submit_plan`。',
  '注意：只声明你**确实打算执行**的操作；计划之外临时决定要用的写类工具仍会单独请求用户确认。',
  '',
].join('\n');

const RAW_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_bookmarks',
      description:
        '列出书签文件夹的直接子项；根层附带所有根分布（书签栏 ≠ 全库）。省略 parentId 用当前文件夹，大文件夹用 offset 分页。',
      parameters: {
        type: 'object',
        properties: {
          parentId: { type: 'string', description: '文件夹 id，省略则默认书签栏' },
          folderPath: { type: 'string', description: '文件夹路径（如"书签栏 > 技术"）' },
          limit: { type: 'integer', description: '条数上限，默认 2000' },
          offset: { type: 'integer', description: '跳过前 N 条（取上一批 nextOffset）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_bookmarks',
      description:
        '按标题/URL 搜索书签，默认 50 条，支持 offset 翻页并带所在路径；semantic=true 走本地语义+关键词混合检索（最多 200 条）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键字' },
          limit: { type: 'integer', description: '条数上限，默认 50' },
          offset: { type: 'integer', description: '跳过前 N 条（取上一批 nextOffset）' },
          semantic: {
            type: 'boolean',
            description: '为 true 时使用语义+关键词混合检索；省略则只按字面关键词搜索',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recent_bookmarks',
      description: '最近添加的书签，可按天数筛选。',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'integer', description: '数量，默认 10' },
          days: { type: 'integer', description: '只看最近 N 天（跨全部文件夹）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_folder_path',
      description: '把书签/文件夹 id 解析成完整路径（如"书签栏 > 技术 > AI"）。',
      parameters: {
        type: 'object',
        properties: { bookmarkId: { type: 'string', description: '书签或文件夹 id' } },
        required: ['bookmarkId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_folder',
      description: '创建书签文件夹；整理时省略 parentId 会落到当前文件夹（没有上下文则书签栏）。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '文件夹名称' },
          parentId: { type: 'string', description: '父文件夹 id。整理某个文件夹时必须传该文件夹的 id；省略会建在当前上下文文件夹（没有上下文则建在书签栏）' },
          parentPath: { type: 'string', description: '父文件夹完整路径（如"书签栏 > 软件工具"）' },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_bookmarks',
      description: '批量创建书签（≤50 条），支持 parentId/parentPath 定位；逐条返回成功/失败明细。',
      parameters: {
        type: 'object',
        properties: {
          parentId: { type: 'string', description: '目标文件夹 id（省略则当前文件夹/书签栏）' },
          parentPath: { type: 'string', description: '目标文件夹路径' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '书签标题' },
                url: { type: 'string', description: '书签地址' },
              },
              required: ['title', 'url'],
              additionalProperties: false,
            },
            description: '1-50 条',
          },
        },
        required: ['items'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_bookmark',
      description: '创建单条书签。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '书签标题' },
          url: { type: 'string', description: '完整 URL' },
          parentId: { type: 'string', description: '父文件夹 id；整理时必须传目标文件夹 id' },
          parentPath: { type: 'string', description: '父文件夹完整路径（如"书签栏 > 软件工具"）' },
        },
        required: ['title', 'url'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_bookmark',
      description: '把书签或文件夹移到目标文件夹（可指定位置）；自动校验目标存在且不会循环嵌套。',
      parameters: {
        type: 'object',
        properties: {
          bookmarkId: { type: 'string', description: '要移动的书签/文件夹 id' },
          parentId: { type: 'string', description: '目标文件夹 id' },
          index: { type: 'integer', description: '可选，目标位置序号（0 起）' },
        },
        required: ['bookmarkId', 'parentId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rename_bookmark',
      description: '重命名书签或文件夹。',
      parameters: {
        type: 'object',
        properties: {
          bookmarkId: { type: 'string', description: '书签/文件夹 id' },
          title: { type: 'string', description: '新名称' },
        },
        required: ['bookmarkId', 'title'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_bookmark_url',
      description: '修改书签 URL（文件夹不可用）。',
      parameters: {
        type: 'object',
        properties: {
          bookmarkId: { type: 'string', description: '书签 id' },
          url: { type: 'string', description: '新的完整 URL' },
        },
        required: ['bookmarkId', 'url'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'classify_urls',
      description:
        '启发式分类 URL（不联网）：root=主页面、page=浅层栏目页、sub=子页面、deep=深层页；「只保留主页面」类清理直接用 cleanup_sweep。',
      parameters: {
        type: 'object',
        properties: {
          urls: {
            type: 'array',
            items: { type: 'string' },
            description: '最多 500 个',
          },
        },
        required: ['urls'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_urls_bulk',
      description:
        '【大库专用】一次批量检测大量 URL 存活（并发 20 路 + 单条 8 秒超时，带进度），只回摘要与死链明细（默认 ≤200 条）。全量死链扫描可直接传入 export_bookmarks 的清单。',
      parameters: {
        type: 'object',
        properties: {
          urls: {
            type: 'array',
            items: { type: 'string' },
            description: '去重后最多 20000 条',
          },
          maxConcurrent: { type: 'integer', description: '并发数，默认 20' },
          timeoutMs: { type: 'integer', description: '单条超时毫秒，默认 8000' },
          maxDeadList: { type: 'integer', description: '死链明细条数，默认 200；0=只回统计' },
        },
        required: ['urls'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stage_organize',
      description:
        '开一个整理暂存批次（拿到 batchId 后把新分类与书签放进去）；应用/放弃由用户在「整理记录」里决定。一般直接用 organize_folder，不要逐个 create+move。',
      parameters: {
        type: 'object',
        properties: {
          folderId: { type: 'string', description: '要整理的文件夹 id；省略用当前文件夹' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'organize_folder',
      description:
        '一次完成整理：按 plan 在目标文件夹（或暂存批次）建/复用分类并移动书签；默认只收直接子书签，书签在子文件夹时传 scope="deep"。替代逐个 create_folder/move_bookmarks；默认开暂存批次，dryRun=true 只预览。',
      parameters: {
        type: 'object',
        properties: {
          folderId: { type: 'string', description: '要整理的文件夹 id（省略用当前文件夹）' },
          folderPath: { type: 'string', description: '要整理的文件夹路径' },
          scope: {
            type: 'string',
            enum: ['direct', 'deep'],
            description: 'direct=只收直接子书签（默认）；deep=递归子树',
          },
          plan: {
            type: 'array',
            description: '分类计划：folder + bookmarkIds；direct 必须直接子书签，deep 可用子树内任意书签；同一条不能重复',
            items: {
              type: 'object',
              properties: {
                folder: { type: 'string', description: '分类标题；同名子文件夹复用' },
                bookmarkIds: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '移入该分类的书签 id',
                },
              },
              required: ['folder', 'bookmarkIds'],
              additionalProperties: false,
            },
          },
          dryRun: { type: 'boolean', description: '只预览，不创建/移动' },
          staging: { type: 'boolean', description: '省略按设置；false=用户明确要求直接落位' },
        },
        required: ['plan'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'auto_categorize',
      description:
        '【大库专用】按注册域名聚类 → 建分类 → 批量移动，一次完成；与书签数量无关。会按域名新建文件夹，只有用户明确要求「按域名/按网站分类」时才可用。',
      parameters: {
        type: 'object',
        properties: {
          folderId: { type: 'string', description: '目标文件夹 id' },
          folderPath: { type: 'string', description: '目标文件夹路径（如"书签栏 > 技术"）' },
          minGroupSize: { type: 'integer', description: '组内至少多少条，默认 2' },
          maxGroups: { type: 'integer', description: '最多分类数，默认 25' },
          foldOverflow: { type: 'boolean', description: '超出 maxGroups 并入「其他」，默认 false' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cleanup_sweep',
      description:
        '【一键清理】扫描→分类→实测存活→删除，一次完成；确认模式出删除提议，无需确认直接删。先 dryRun=true，不要分页拉清单。',
      parameters: {
        type: 'object',
        properties: {
          folderId: { type: 'string', description: '目标文件夹 id（省略用当前文件夹）' },
          folderPath: { type: 'string', description: '目标文件夹路径' },
          beforeYear: { type: 'integer', description: '只处理该年前添加的（如 2026）' },
          keepOnly: { type: 'string', enum: ['root', 'page'], description: 'root=仅主页面（默认）' },
          checkReachable: { type: 'boolean', description: '实测保留候选，默认 true' },
          recursive: { type: 'boolean', description: '递归，默认 true' },
          dryRun: { type: 'boolean', description: '只预览，不生成提议' },
          limit: { type: 'integer', description: '上限，默认 1000' },
          offset: { type: 'integer', description: '跳过前 N 条' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_urls',
      description: '并发检测少量 URL 是否存活（HEAD，8 秒超时，≤50 个）；大清单用 check_urls_bulk。',
      parameters: {
        type: 'object',
        properties: {
          urls: { type: 'array', items: { type: 'string' }, description: '要检测的 URL 列表' },
        },
        required: ['urls'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stats',
      description: '统计书签整体状况：总数、文件夹数、空文件夹数、超过 2 年未访问的书签数、各根目录分布。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_all_folders',
      description: '一次列出全部文件夹（id + 完整路径 + 递归书签数）；先看 roots 分布，判断书签在哪个根/分类。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '条数上限，默认 200' },
          offset: { type: 'integer', description: '跳过前 N 个' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_bookmarks',
      description: '批量移动多个书签/文件夹到目标文件夹（一次调用替代多轮移动，效率更高）。',
      parameters: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, description: '要移动的书签/文件夹 id 列表（最多 50 个）' },
          parentId: { type: 'string', description: '目标文件夹 id' },
          index: { type: 'integer', description: '目标位置（可选）' },
        },
        required: ['ids', 'parentId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'copy_bookmark',
      description: '复制书签或文件夹（深拷贝）到目标文件夹。',
      parameters: {
        type: 'object',
        properties: {
          bookmarkId: { type: 'string', description: '要复制的书签/文件夹 id' },
          parentId: { type: 'string', description: '目标文件夹 id' },
          title: { type: 'string', description: '可选的副本新标题（仅书签）' },
        },
        required: ['bookmarkId', 'parentId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_plan',
      description:
        '计划模式下，动手前一次性声明本轮写操作（仅登记，零副作用）；确认一次覆盖整轮，未声明的写操作仍需单独确认。',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: '按执行先后排列',
            items: {
              type: 'object',
              properties: {
                tool: { type: 'string', description: '写类工具名，如 move_bookmarks' },
                summary: { type: 'string', description: '一句话说明' },
                count: { type: 'integer', description: '影响条数' },
              },
              required: ['tool'],
              additionalProperties: false,
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_bookmark',
      description: '在浏览器新标签页中打开书签（background=true 时后台打开）。',
      parameters: {
        type: 'object',
        properties: {
          bookmarkId: { type: 'string', description: '书签 id' },
          background: { type: 'boolean', description: '是否后台打开，默认 false（前台）' },
        },
        required: ['bookmarkId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_bookmarks',
      description: '批量打开书签（自动去重，≤20 个）；background=true 全部后台打开。',
      parameters: {
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            description: '书签 id 列表（1-20 个）',
          },
          background: { type: 'boolean', description: '是否后台打开，默认 false' },
        },
        required: ['ids'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_empty_folders',
      description: '列出所有空文件夹（含完整路径）；删除仍走 propose_deletions。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_folder_content',
      description: '查看文件夹结构（含子文件夹与书签，可控制递归深度）；整理前先摸清结构。',
      parameters: {
        type: 'object',
        properties: {
          folderId: { type: 'string', description: '文件夹 id' },
          folderPath: { type: 'string', description: '文件夹路径（如"书签栏 > 技术"）' },
          depth: { type: 'integer', description: '递归深度 1-3，默认 1' },
          limit: { type: 'integer', description: '每层书签上限，默认 100' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'export_bookmarks',
      description:
        '导出扁平书签清单（完整 url、收藏日期 YYYY-MM-DD、可选 id）；scope=all/folder，按 offset/maxItems 分页（返回 nextOffset）。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'folder'], description: '默认 all' },
          folderId: { type: 'string', description: 'scope=folder 时' },
          folderPath: { type: 'string', description: 'scope=folder 时' },
          format: { type: 'string', enum: ['markdown', 'json'], description: '默认 markdown' },
          maxItems: { type: 'integer', description: '本批条数，默认 500' },
          offset: { type: 'integer', description: '跳过前 N 条' },
          includeId: { type: 'boolean', description: '每行附带 id' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'merge_folders',
      description: '把 sourceId 的全部内容移入 targetId（保持顺序）；源文件夹清空后自动提议删除（仍要确认）。',
      parameters: {
        type: 'object',
        properties: {
          sourceId: { type: 'string', description: '源文件夹 id' },
          targetId: { type: 'string', description: '目标文件夹 id' },
        },
        required: ['sourceId', 'targetId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_duplicates',
      description: '按归一化 URL 查重（重复最多的在前）；删除仍走 propose_deletions。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '最多返回组数，默认 50' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'dedupe_bookmarks',
      description:
        '一键去重（归一化 URL，忽略片段/查询/www/尾斜杠）：每组保留 1 条。保留顺序：自定义标题→最近使用→最早收藏→id。先 dryRun=true；确认模式只提议，无需确认模式直接删（可撤销）。',
      parameters: {
        type: 'object',
        properties: {
          folderIds: { type: 'array', items: { type: 'string' }, description: '只在这些文件夹查重（不传=全库）' },
          limit: { type: 'integer', description: '最多处理组数，默认 100' },
          dryRun: { type: 'boolean', description: 'true=只出计划、不改动' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sort_folder',
      description: '按 title/url/dateAdded/dateLastUsed 对文件夹子项排序（文件夹置顶），写入真实顺序。',
      parameters: {
        type: 'object',
        properties: {
          parentId: { type: 'string', description: '要排序的文件夹 id' },
          by: { type: 'string', enum: ['title', 'url', 'dateAdded', 'dateLastUsed'], description: '默认 title' },
        },
        required: ['parentId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_deletions',
      description:
        '【删除安全机制】提交"删除提议"。默认模式下需要用户确认后才真正执行；如果用户开启了"无需确认"模式则会自动执行。用于建议清理死链、过期促销页、失效文档、长期未访问的书签。每次调用都会生成待确认列表。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                bookmarkId: { type: 'string', description: '要删除的书签/文件夹 id' },
                reason: { type: 'string', description: '删除理由（必须具体可信）' },
              },
              required: ['bookmarkId', 'reason'],
              additionalProperties: false,
            },
          },
        },
        required: ['items'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_all_bookmarks',
      description:
        '【危险操作】请求删除全部书签（清空书签栏/其他书签/移动设备的所有内容，根文件夹保留）。默认模式下会生成"删除全部"提议等待用户确认；如果用户开启了"无需确认"模式则直接执行。仅在用户明确要求"清空/删除全部书签"时使用，并先告知后果。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '删除理由（可选，会展示给用户）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remember',
      description: '记录一条跨会话长期记忆（偏好/习惯/规则）；用户说「记住…」「以后都…」时主动调用。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要长期记住的内容' },
          category: {
            type: 'string',
            enum: ['preference', 'rule', 'habit', 'custom'],
            description: 'preference=偏好，rule=规则，habit=习惯，custom=其他',
          },
        },
        required: ['content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall_memories',
      description:
        '查询长期记忆库中的偏好与规则。支持 query 关键词搜索，省略 query 则返回全部已记录的记忆项。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，省略则返回全部记忆' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'forget_memory',
      description:
        '从长期记忆库中删除指定的记忆项。可传入记忆 id 或根据 query 关键词匹配要遗忘的内容。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '记忆项 id' },
          query: { type: 'string', description: '要遗忘或删除的记忆关键词或描述' },
        },
        additionalProperties: false,
      },
    },
  },
];

/**
 * 工具描述的「压缩视图」。
 *
 * 35 个工具的完整 schema 每轮请求约 5.7k token（占总固定开销 80%），而其中大量文字
 * 是给开发者看的背景说明、示例和重复的限制句。模型真正需要的只有：**这个工具做什么、
 * 关键参数是什么、什么时候不该用**。因此保留一份详尽的 RAW 定义作为源码事实，
 * 发给模型前再过一遍 lossy 压缩——参数名、类型、required、enum 一个不动。
 *
 * 约束：
 *  - 只删/缩短 description，不改任何 schema 结构；
 *  - 关键前置条件（parentId、暂存开关、删除确认）必须留在描述里；
 *  - 压缩后仍要能通过「提示词禁止/允许不冲突」守卫。
 */
const TOOL_SUMMARY: Record<string, string> = {
  list_bookmarks: '列出文件夹的直接子项（id/标题/URL/文件夹），支持路径与 offset 分页；省略 parentId 时用当前文件夹。',
  search_bookmarks: '按标题/URL 搜索书签；默认 50 条，支持 offset 分页；semantic=true 走语义混合检索。',
  get_recent_bookmarks: '最近添加的书签，可按天数筛选。',
  get_folder_path: '把书签/文件夹 id 解析成完整路径。',
  create_folder: '新建文件夹；整理某个文件夹时必须显式传 parentId。',
  create_bookmarks: '批量创建书签（≤50 条），parentId/parentPath 定位目标。',
  create_bookmark: '创建单条书签。',
  move_bookmark: '移动单条书签到指定文件夹。',
  rename_bookmark: '重命名书签或文件夹。',
  update_bookmark_url: '修改书签 URL。',
  classify_urls: '把 URL 归为主页面/栏目页/深层页，供清理判断。',
  check_urls_bulk: '批量实测 URL 存活，只回摘要与死链明细。',
  stage_organize: '开整理暂存批次（高级工具；一般直接用 organize_folder）。',
  auto_categorize: '按域名聚类整理文件夹并批量移动；仅在用户明确要求按网站/域名分类时用。',
  cleanup_sweep: '一键清理文件夹：筛选→存活检测→删除提议；仅用户明确要求清理时用。',
  check_urls: '检测少量 URL 是否存活。',
  stats: '统计书签/文件夹数量与最近变化。',
  list_all_folders: '列出所有文件夹的 id、路径与递归书签数；先看 roots 分布，判断书签实际在哪个根/分类。',
  move_bookmarks: '批量移动书签到同一文件夹，保留顺序。',
  copy_bookmark: '复制书签到另一个文件夹。',
  submit_plan: '计划模式下，动手前一次性声明本轮写操作。',
  open_bookmark: '在浏览器打开一个书签。',
  open_bookmarks: '批量打开书签（≤10 条）。',
  list_empty_folders: '列出空文件夹，供清理。',
  get_folder_content: '递归读取文件夹内容，适合看结构。',
  export_bookmarks: '分页导出书签 HTML/JSON 供分析；不会写用户磁盘。',
  merge_folders: '把源文件夹内容并入目标文件夹。',
  find_duplicates: '按 URL/标题查找重复书签，只读。',
  dedupe_bookmarks: '批量去重并保留一条，删除走确认。',
  sort_folder: '按标题/日期/URL 排序文件夹。',
  propose_deletions: '提交删除提议，等用户确认；默认不直接删。',
  delete_all_bookmarks: '清空书签（危险，需确认）。',
  remember: '记录一条长期偏好/规则。',
  recall_memories: '查询长期记忆。',
  forget_memory: '删除一条长期记忆。',
  organize_folder: '一次完成整理：按 plan 在目标文件夹（或暂存批次）内建分类并移动书签；书签都在子文件夹时显式传 scope:"deep" 递归整理。',
};

/**
 * 明显到不需要说明的参数名。模型从名字和类型就能正确填；
 * 保留它们只会让每轮 schema 多几百 token。parentId 例外——它是最容易
 * 被省略、且一省略就落到书签栏根的危险参数，必须保留一句前置条件。
 */
const BARE_PARAM_NAMES = new Set([
  'title', 'url', 'query', 'count', 'bookmarkId', 'id', 'ids', 'index',
  'days', 'name', 'value', 'folderId', 'folderPath', 'parentPath',
  'folder', 'bookmarkIds', 'reason', 'category', 'enabled', 'text', 'plan',
]);

function trimDescription(text: string, max = 78): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  const cut = oneLine.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('，'));
  return (sentence > max * 0.45 ? cut.slice(0, sentence) : cut).trimEnd() + '…';
}

/** 只压缩 description，结构原样保留（JSON Schema 的 required/enum/type 不动） */
function compactSchema(node: unknown, key = ''): unknown {
  if (Array.isArray(node)) return node.map((item) => compactSchema(item));
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };

  if (typeof out.description === 'string') {
    if (key && BARE_PARAM_NAMES.has(key) && !src.type?.toString().includes('object') && !src.enum) {
      delete out.description;
    } else {
      out.description = trimDescription(out.description, key === 'parentId' ? 52 : 78);
    }
  }
  if (out.properties && typeof out.properties === 'object') {
    const props = out.properties as Record<string, unknown>;
    out.properties = Object.fromEntries(
      Object.entries(props).map(([name, schema]) => [name, compactSchema(schema, name)]),
    );
  }
  if (out.items) out.items = compactSchema(out.items, key);
  return out;
}

function compactToolDefinition(def: ToolDefinition): ToolDefinition {
  return {
    type: 'function',
    function: {
      name: def.function.name,
      description: TOOL_SUMMARY[def.function.name] ?? trimDescription(def.function.description, 110),
      parameters: compactSchema(def.function.parameters) as Record<string, unknown>,
    },
  };
}

export const TOOL_DEFINITIONS: ToolDefinition[] = RAW_TOOL_DEFINITIONS.map(compactToolDefinition);

/**
 * 实际发给模型的定义：去掉 `additionalProperties: false`。
 *
 * 这个键对 OpenAI 兼容接口不是必填，zod 也会静默剥离未知键；
 * 36 个工具每个多 7 token，合计约 290 token/轮，纯属白付。
 * 源码保留完整定义（契约测试仍能检查），发送层用这份精简副本。
 */
function stripAdditionalProperties(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripAdditionalProperties);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    // 只删这个键本身；数组 items、allOf/oneOf、properties 里的对象都要继续递归
    if (key === 'additionalProperties') continue;
    out[key] = stripAdditionalProperties(value);
  }
  return out;
}

export const API_TOOL_DEFINITIONS: ToolDefinition[] = TOOL_DEFINITIONS.map((def) => ({
  type: 'function',
  function: {
    name: def.function.name,
    description: def.function.description,
    parameters: stripAdditionalProperties(def.function.parameters) as Record<string, unknown>,
  },
}));


/**
 * 给模型的「现在几点」上下文。
 *
 * 为什么必须有：工具回填的 `dateAdded` / `dateLastUsed` 是**原始毫秒时间戳**，
 * 而系统提示词原先没有任何"今天是什么时候"的信息——模型只能拿自己的训练截止日
 * 当"现在"。于是「找出超过 2 年没访问的书签」「上周收藏的」这类**明确的时间判断会算错**，
 * 而且错得很自信。
 *
 * 这一句成本极低（几十 token），却是所有时间相关判断的前提。
 */
export function buildTimeContext(now: Date = new Date(), timeZone = resolveTimeZone()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  // 用本地时间构造"人类可读"的那一行（模型读的是本地时间，不是 UTC）
  let human = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  let isoDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  let offsetHint = '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const y = get('year');
    const mo = get('month');
    const d = get('day');
    const h = get('hour');
    const mi = get('minute');
    if (y && mo && d) {
      isoDate = `${y}-${mo}-${d}`;
      human = `${y}-${mo}-${d} ${h}:${mi}`;
    }
    const offsetMinutes = -now.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const oh = pad(Math.floor(Math.abs(offsetMinutes) / 60));
    const om = pad(Math.abs(offsetMinutes) % 60);
    offsetHint = `，UTC${sign}${oh}:${om}`;
  } catch {
    // 时区不可用时退回本地时间，功能不受影响
  }
  return `\n\n## 当前时间\n现在是 ${human}（${timeZone}${offsetHint}），今天是 ${isoDate}。\n工具返回的 \`dateAdded\` / \`dateLastUsed\` 是 Unix 毫秒时间戳。判断「多久以前」「是否超过 N 年」「最近/上周」时，一律以上面这个当前时间为基准换算，不要用你的训练数据里的日期。`;
}

function resolveTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
