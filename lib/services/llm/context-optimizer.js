import { hash } from 'node:crypto';

// 仅供模型阅读的 DSH 0.14.1 说明副本。键为原工具名；digest 是
// SHA-256(JSON.stringify([description, parameters])) 的前 128 位。
// 宿主更新、同名第三方定义、参数变化均回退原文。更新摘要时须复核限制并更换版本标记。
const compact = process.env.DSH_ACP_COMPACT_CONTEXT !== '0';
const reviewed = {
  agent_teams_add_member: {
    digest: '69a2e7acb7fcd13a9cf1ba84ae073d2c',
    description: "Add roster member. Planning/idle: no model. After approval first ready task/message starts durable session.",
    fields: {
      "properties.role": "E.g. engineer/reviewer.",
      "properties.executionPrompt": "Member instructions, editable while staged.",
      "properties.provider": "Provider only on explicit user request; needs model. Default configured member route or captain.",
      "properties.model": "Verbatim model incl /. Default memberModel with configured memberLlmProvider, else captain.",
      "properties.reasoning_effort": "Supported effort id or default. Omit: inherit captain only on same route, else target default.",
      "properties.tool_policy": "Owner toolPolicies id. Allow-list retains four coordination tools; never restores captain-only tools. Omit for defaults.",
    },
  },
  agent_teams_amend_task: {
    digest: '8f097cf18ad37aa4d5226ddcb91edf89',
    description: "Captain only: fix impossible objective/acceptance/verify/inScope/outOfScope on nonterminal quality task before review/requirements judgment. Records prior values/reason. Replace lists in full; implementer rereads before next gate.",
    fields: {
      "properties.reason": "Contract error for revision log.",
      "properties.acceptance": "Full replacement criteria.",
      "properties.verify": "All replacement checks.",
      "properties.inScope": "All workspace-relative allowed paths.",
      "properties.outOfScope": "All workspace-relative excluded paths.",
    },
  },
  agent_teams_approve: {
    digest: 'ea42f928455f0d13f4c30be5cc381c39',
    description: "Start staged plan ONLY on explicit user approval in a new turn, never in the creation/edit turn. Same as Web Approve & Run.",
  },
  agent_teams_claim_task: {
    digest: 'edf803675368e7f3e903cb1f1a0c9bef',
    description: "Member claims own ready task or gets current attempt_id for updates. One unfinished task. Retry/reassignment invalidates id. Captain dispatches via reassign_task.",
  },
  agent_teams_create: {
    digest: '0fc085e97e6563366e3ef6eca4c1ab3a',
    description: "Create team. approval=required stages roster/tasks until explicit user Web approval; automatic starts now. Profiles expand roster; seed adds tasks, captain designs graph.",
    fields: {
      "properties.name": "Stable team id.",
      "properties.description": "Team goal.",
      "properties.plan": "Atomic ordinary roster+DAG, excludes profile. Quality gates need create_task with contract.",
      "properties.plan.properties.tasks.items.properties.id": "Local dependency ref mapped to durable task id.",
      "properties.approval": "required: stage for explicit review; automatic (default): start now.",
    },
  },
  agent_teams_create_task: {
    digest: 'ef32be745d25f7d841b0b7c22ab4f5ee',
    description: "Create team task. Work includes research/audits. Review gates existing implementation/repair only. Always supply subject. After all dependencies complete, assigned members still claim first.",
    fields: {
      "properties.dependencies": "Task IDs required before claim.",
      "properties.round": "Review/requirements/repair, 1-based.",
      "properties.objective": "Quality: required, nonempty.",
      "properties.inScope": "Allowed relative POSIX workspace paths.",
      "properties.outOfScope": "Forbidden relative POSIX workspace paths.",
      "properties.acceptance": "Quality: required criteria.",
      "properties.verify": "Implementation/repair: required commands.",
      "properties.sourceTaskId": "Source artifact/task; required for repair.",
      "properties.coverageOf": "Covered constraints/goals.",
      "properties.resume": "Atomically unhalt before creation.",
      "properties.resumeReason": "Nonempty if resuming.",
      "properties.subject": "Nonempty title mandatory even for verification/review.",
      "properties.assignee": "Member name, else shared pool. Role/subject/description never assign.",
      "properties.kind": "Default work (no gates regardless of subject). Quality needs contract. Early implementation must depend on requirements.",
      "properties.reviewedTaskId": "review needs existing implementation/repair id; external audit is work.",
    },
  },
  agent_teams_delete: {
    digest: 'ea5a514e0507e5c1cdf7efc3e162503b',
    description: "On completion/explicit abandonment, interrupt members and archive tasks/mailboxes, replacing previous same-name archive.",
  },
  agent_teams_edit_plan: {
    digest: '9d4453d226cd522793f90c56e50daa54',
    description: "Atomic ordered plan edits. Staged: roster/tasks. Running: update_task only for unattempted pending work; ready work scheduled on commit. Never edit .agent-teams files.",
    fields: {
      "properties.operations": "Ordered all-or-none; running only update_task on unstarted pending tasks.",
      "properties.operations.items.properties.tool_policy": "Owner policy id; empty string resets defaults.",
    },
  },
  agent_teams_reassign_task: {
    digest: 'f54b79c24bb381971098503586ad5e90',
    description: "Atomic retry/reassign: ready unfinished or failed task. Revoke before interrupt. Captain: one takeover, finish this turn; idle returns unfinished task to pool.",
    fields: {
      "properties.assignee": "Active member name or assignee=\"captain\".",
      "properties.reason": "Why retry/reassign.",
    },
  },
  agent_teams_resume: {
    digest: '6842dc0ee0cec03f916c6372ebbdd10f',
    description: "Resume with non-empty reason. Paused: revive unfinished members with history. Halted: pending only, never cancelled.",
  },
  agent_teams_send_message: {
    digest: '2fb95972f7273e7d66883d41311ac7df',
    description: "Durable coordination/current-task message to captain/member; wakes idle or arrives next step. Create/reassign new work; avoid status nudges.",
    fields: {
      "properties.from": "Defaults to calling captain/member.",
      "properties.source_task_id": "Sender task, not recipient. Members pair with source_attempt_id; captain guidance normally omits both.",
      "properties.source_attempt_id": "Current sender capability with source_task_id. Reject stale. Omit for captain guidance.",
    },
  },
  agent_teams_status: {
    digest: '34a817853a6af00f9ee592a83b0f1f2d',
    description: "Team activity/tasks, dependencies, owners, output. Captain: all mail; members: own inbox only. Check on progress/request. End turn after dispatch; never poll.",
  },
  agent_teams_update_task: {
    digest: '29789cf467859ea43a5f9ee864baef61',
    description: "Update current attempt only. Captain must take over active member work first via reassign_task. Terminal verdict/result immutable; owner/captain may append attributed acceptanceResults/commandsRun/evidence_note.",
    fields: {
      "properties.changedPaths": "Implementation/repair edits: workspace-relative POSIX.",
      "properties.attempt_id": "Members always supply current claimed/assigned id, even failed reviews. Missing: retry same id, not revoked.",
      "properties.output": "in_progress: short handoff note. Final results immutable.",
      "properties.evidence_note": "Append terminal observation only; no reopening/result change.",
      "properties.verdict": "Required to complete requirements/review. needs_revision/reject must fail.",
      "properties.findings": "needs_revision/reject require findings: id,severity,problem,requiredFix.",
      "properties.acceptanceResults": "Per criterion in order: {criterion,status:passed|failed,evidence?}.",
      "properties.commandsRun": "Per verify command in order: {command,status:passed|failed,exitCode?,evidence?}.",
    },
  },
  ask_user_question: {
    digest: 'fd92a7a8912413dddc42045174adba32',
    description: "Ask concise confirmation, choice or missing info. Empty selected without custom means skip: continue, never repeat or infer consent.",
    fields: {
      "properties.questions": "Ask before proceeding.",
      "properties.questions.items.properties.options": "Recommendation first with suffix (Recommended).",
    },
  },
  create_goal: {
    digest: '2850935a3f01f0620c207ff5fdd187bc',
    description: "Persist automatic continuation for direct human long-running objectives, even without the word goal. Not for single-turn work.",
    fields: {
      "properties.objective": "Direct human completion objective.",
      "properties.max_goal_rounds": "Positive safe-integer auto-round cap.",
    },
  },
  edit: {
    digest: 'e6cd5cfd9c5065b836b46734cb024b24',
    fields: {
      "properties.new_string": "Literal replacement; empty deletes match.",
      "properties.file_path": "Backend path. Supply before old_string/new_string.",
      "properties.replace_all": "Default false: old_string must be unique. True: replace all.",
    },
  },
  // Keep the pattern example outside schema comments: the globstar slash would close the comment.
  glob: {
    digest: '45625019f870c44bf88c3431ff779d5d',
    description: "File glob including hidden/ignored, not directories. Up to 100 by mtime; overflow reports full list path. For direct files in sub use pattern **/sub/*.txt.",
    fields: {
      "properties.pattern": "No leading /. *.txt matches basename at any depth. Check exact parent for root or if names repeat.",
      "properties.path": "Directory; default and relative base: workspace.",
    },
  },
  grep: {
    digest: '1a5a5e806bb56bea4bd07b548926c526',
    description: "Search via ripgrep. Group numbered lines by file; max 250 matches, then report full list path.",
    fields: {
      "properties.pattern": "ripgrep regex.",
      "properties.path": "File/dir; default and relative base: workspace.",
      "properties.include": "One glob, e.g. *.{js,jsx}; no lists, no negation.",
    },
  },
  install_local_workbench: {
    digest: 'acf58cc339cf876dcf09ec8a198091a4',
    description: "Install requested built .tgz profile-wide via Plugin Manager. Replace only with explicit update consent. Verify applied UI; restart-required: ask user after task, never restart self. Failed/cancelled/overridden inactive. Never bypass denial via CLI/profile.",
  },
  job_output: {
    digest: '75d4ba119af92e320699d6b7ffb4d741',
    fields: {
      "properties.job_id": "Background job id from launcher.",
      "properties.wait": "Block until done/timeout; job survives timeout. Default false.",
      "properties.timeout_ms": "wait=true max ms; configured default and cap.",
    },
  },
  list_agents: {
    digest: '823fab35b26896bf8299bd55cc69cd93',
    description: "List root/self/continuable descendants by path, description/status. Message any. Inactive ≠ done; corrupt/unsupported/unavailable hides descendants only. Direct child notifies active parent; no polling.",
  },
  list_subagent_models: {
    digest: 'bd7d425e37cdae54abcade8318d2afb6',
    description: "Choose child route/effort: no args lists authorized providers; provider lists models; both show efforts. Omit empty fields.",
  },
  load_workspace_dependencies: {
    digest: 'a9fb0cfb1fa00cccc41a1ac28f1c49cd',
    description: "Bundled Python/library paths and versions for Office (numpy,pandas,docx,pptx,openpyxl,Pillow,lxml,XlsxWriter), unless other environment requested. If provided run pnpm with returned Node and script. No PATH/config changes.",
  },
  office_template: {
    digest: '5f5b7010d13d78f17093a9d95a8f2d71',
    description: "Prepare fresh Word/Excel example and design inputs. Word: editable_paragraphs → office_template_write. Excel: XLSX + office-xlsx + load_workspace_dependencies. Replace sample facts and present.",
    fields: {
      "properties.template_id": "Selected Office template ID.",
    },
  },
  office_template_write: {
    digest: '90b45ff62214525491a656ab048c4733',
    description: "New Word from native template: use office_template paragraph IDs. Replace all sample facts, clone additions, remove unused body paragraphs. Host preserves layout/fonts/borders/page footers and verifies.",
    fields: {
      "properties.output_path": "New workspace .docx.",
      "properties.removals": "Unused can_remove paragraph IDs.",
      "properties.replacements": "Full text per ID including issuer.",
      "properties.replacements.items.properties.runs": "Optional styled fragments with original run IDs; must concatenate to full text.",
      "properties.additions.items.properties.runs": "Optional styled fragments with original run IDs; must concatenate to full text.",
    },
  },
  plugin_manager: {
    digest: '0639e6f6148d4ce17974868ea9b441e5',
    description: "Profile-wide list/toggle/install/remove. All actions require danger-full-access or per-call approval (mode unchanged). List exact IDs first. Allowed build scripts may run. Live changes/upgrades immediate; follow nextStep if unapplied. engines.dsh or DSH peer mismatch blocks use. Warn of crashes/data loss and obtain explicit exact version-pair permission before exemption.",
    fields: {
      "properties.limit": "Page size 1–100; default 25.",
      "properties.target": "Action-specific entry id/package/spec; Official install_bundle uses list_bundles installTarget.spec.",
      "properties.enabled": "Required for set; install defaults true. Exemption true grants, false revokes.",
      "properties.runtimeVersion": "Exact DSH version from list_version_exemptions. Use manifest package-name@version, never alias/range.",
      "properties.registry": "User-named npm registry first, else configured registry; configured fallbacks on unreachability.",
    },
  },
  ppt_template_create_project: {
    digest: 'fe69fcb67134d2157a75d995fbbde02d',
    description: "Copy editable template into standalone PPTD. Edit copy only. Replace untrusted sample facts; retain reviewed branding/layout.",
  },
  pptd_check: {
    digest: 'c847f4b5ae284ed0e5d2ccfb0ccd1d34',
    description: "Read-only PPTD issues by page/file/elementId with fixes. needs_revision: fix and recheck. No publication/slot.",
    fields: {
      "properties.project_path": "Workspace PPTD dir or .pptd manifest.",
    },
  },
  pptd_import: {
    digest: 'f177c32331b1abe5681a166b87938a32',
    description: "Start supplied PPTX template/example here → editable standalone PPTD v2. Inspect/edit manifest and page YAML via pptd_list_files/read_file/write_file.",
    fields: {
      "properties.pptx_path": "Workspace-relative .pptx.",
      "properties.output_directory": "New workspace-relative dir; default <source>-pptd. Never overwrite.",
      "properties.strict": "Require lossless coverage including images.",
    },
  },
  pptd_render: {
    digest: 'fa6c85d96525948102c1b3df0cae486a',
    description: "Compile workspace PPTD to editable PPTX and browser delivery with host safeguards. needs_revision returns check, no export. Only exported delivers; each success creates new public folder with PPTD source beside PPTX.",
    fields: {
      "properties.project_path": "Workspace PPTD dir or .pptd manifest.",
      "properties.output_file": "New workspace-relative .pptx.",
    },
  },
  pptd_write_file: {
    digest: '115ff7e7a8195301d2f8ab587ddcf4dc',
    fields: {
      "properties.project_path": "Workspace PPTD dir; create if missing.",
      "properties.expected_sha256": "Replace: current SHA-256 required. Create: omit or empty.",
    },
  },
  present: {
    digest: '0c16ad1d94471a05d3028603a5222b5a',
    description: "Declare final files (not copies), especially Office. May display after turn; link earlier reviews instead. Prefer reply if sufficient.",
    fields: {
      "properties.files": "Prefer 1–2, max 4 per call.",
    },
  },
  pwsh: {
    digest: 'd9f03d1c0534cd1f9674977078f20aa3',
    description: "Fresh pwsh -Command, stdout/stderr tail + full path if available. Use workdir not cd, Windows paths, $env:NAME and managed $env:DSH_* facts. Put description first. Verify resolved absolute targets before delete/move. Avoid automatic variables (case-insensitive). Windows forced exit 1 without signal may be interruption. Never bypass sandbox denial. Read-only ConstrainedLanguage: cmdlets/core types only; workspace-write normally FullLanguage. Confined named pipes unavailable: captured child stdio EPERM; no workaround retry; seek approval for exact command or avoid captured output. PowerShell pipelines unaffected.",
    fields: {
      "properties.description": "UI: concise active voice, 5–10 words describing command.",
      "properties.timeoutMs": "Milliseconds; configured default/cap. Expiry backgrounds job, not kill.",
      "properties.workdir": "Directory; default and relative base: workspace.",
      "properties.run_in_background": "Immediate job id, no timeout. Use job_output/job_kill.",
    },
  },
  schedule_create: {
    digest: '43616e943a7d41629b0aa75ac62dd0ad',
    description: "Deliver scheduled user prompts per rrule. Returns id, scheduledAt UTC and scheduledAtLocal. Only latest missed after downtime; crash may repeat delivery.",
    fields: {
      "properties.prompt": "Instruction per occurrence.",
      "properties.title": "User language action + object ≤120 chars. No timing/status/ids/bracket suffix.",
      "properties.target": "this_session: reminders/follow-ups here. new_once: one new reusable session at first delivery. Both wait on prior delivery and keep latest missed. new: fresh each time. New sessions inherit cwd/preset. Use new_once/new when requested.",
    },
  },
  schedule_edit: {
    digest: '175844cc8e0f6af7cf74310a1331558f',
    fields: {
      "properties.action": "Update ≥1 field or delete task.",
      "properties.prompt": "New instruction per run.",
      "properties.rrule": "As in schedule_create.",
      "properties.title": "User language action + object ≤120 chars. No timing/status/ids/bracket suffix.",
      "properties.target": "Omit to keep target/settings. As schedule_create; new_once allocates a different session. New targets capture cwd/preset.",
      "properties.active": "False pauses; true needs future occurrence or new rrule.",
      "properties.expectedUpdatedAt": "Latest updatedAt. Mismatch: schedule_conflict, no change.",
    },
  },
  schedule_list: {
    digest: '79bda5e6f6050a780385739ba44dbd9f',
    fields: {
      "properties.limit": "Page size 1–500; default 100.",
      "properties.active": "True active, false paused/ended, omit all.",
    },
  },
  subagent: {
    digest: 'cc0b19c1d3472e62b0f21f65a42ab6db',
    description: "Independent self-contained delegation; returns name immediately. Result not steps. Active parent notified with answer unless child just messaged. Steer/resume via send_message. Omit provider/model/reasoning_effort for child defaults then compatible parent.",
    fields: {
      "properties.model": "Provider model id; needs provider.",
      "properties.cwd": "Initial child cwd relative to yours, inherits if omitted. Later changes independent.",
      "properties.description": "3–5 words for display in user language.",
      "properties.name": "Unique child name: lowercase letters/digits/hyphens, starts with letter, ≤32 chars. lead reserved. Default agent-N.",
      "properties.prompt": "Self-contained task incl all context; no inherited conversation.",
      "properties.reasoning_effort": "Needs provider+model. Omit for model default, even on parent route.",
    },
  },
  subagent_fork: {
    digest: '3393373e6539b77f7485a27a72910c74',
    description: "Delegate with completed turns only (not current). Returns name immediately, result not steps. Active parent notified with answer unless child just messaged. Steer/resume via send_message.",
    fields: {
      "properties.cwd": "Initial child cwd relative to yours, inherits if omitted. Later changes independent.",
      "properties.description": "3–5 words for display in user language.",
      "properties.name": "Unique child name: lowercase letters/digits/hyphens, starts with letter, ≤32 chars. lead reserved. Default agent-N.",
      "properties.prompt": "Only new instructions; child sees completed turns.",
    },
  },
  todo_write: {
    digest: '47b53ef854e93e493ef50eee81a644f6',
    description: "Plan multistep work before starting: one item/step. Keep active items in_progress (multiple only if parallel), mark completed immediately. Skip trivial tasks.",
    fields: {
      "properties.todos": "Replace entire list.",
    },
  },
  update_goal: {
    digest: 'b21db91e994a160a2742321df05db695',
    fields: {
      "properties.revision": "Exact positive get_goal revision.",
      "properties.objective": "Edit only: new objective.",
      "properties.max_goal_rounds": "Edit only: new cap.",
      "properties.blocked_reason": "Required for blocked only: persistent condition preventing progress.",
    },
  },
  wait_agent: {
    digest: 'a0c61f4a77996701470e514b6219dc29',
    description: "Wait for agent/user input at next step. Pending input returns immediately (timedOut:false), delivered after code finishes.",
    fields: {
      "properties.timeout_ms": "10000–3600000 ms, default 30000.",
    },
  },
  workflow: {
    digest: 'f2d2b57db67a64ab5296cfa8781c79c7',
    description: "JS subagent fan-out. await agent(prompt,opts?) returns final text or validated object with opts.schema (object root; type/properties/required/additionalProperties/items/enum/const/oneOf only); child failure null. Options label,phase,provider,model. Prefer pipeline(items,...stages) per item (prev,item,index), no barrier. If a stage throws: item → null, skip remaining stages for it; other items continue. parallel(thunks) waits all; throw→null. Both async arrays. phase(title), log(message), args verbatim. Invalid hooks/options/schema/caps abort script. No filesystem/network/timers/Node.",
    fields: {
      "properties.meta": "Plain JSON identity, not code.",
      "properties.script": "Plain JS, no TypeScript/export const meta. Top-level await OK. End return <JSON-serializable value>.",
      "properties.args": "JSON args global; wrap bare arrays as object field.",
      "properties.run_in_background": "Job id now; result via notice.",
    },
  },
  write: {
    digest: 'eee16dcef234d735a10adf919c8bc835',
    fields: {
      "properties.file_path": "Backend path. Supply before content.",
    },
  },
};

export function hasContextRevision(tool) {
  return (typeof tool.description === 'string' && tool.description.length > 180) ||
    (typeof tool.name === 'string' && Object.hasOwn(reviewed, tool.name));
}
export const contextRevision = compact ? 'dsh-brief-v2' : 'dsh-full-v1';

// 只替换已核对过的说明字符串。绝不修改注册表或发送给执行器的 schema。
export function presentationOf(tool) {
  if (!compact || typeof tool.name !== 'string' || !Object.hasOwn(reviewed, tool.name)) return tool;
  const rule = reviewed[tool.name];
  try {
    const original = JSON.stringify([tool.description, tool.parameters]);
    if (hash('sha256', original).slice(0, 32) !== rule.digest) return tool;
    let parameters = tool.parameters;
    if (rule.fields) {
      parameters = JSON.parse(original)[1];
      for (const [path, summary] of Object.entries(rule.fields)) {
        let node = parameters;
        for (const part of path.split('.')) node = node[part];
        if (typeof node?.description !== 'string') return tool;
        node.description = summary;
      }
    }
    return { ...tool, parameters, description: rule.description ?? tool.description };
  } catch {
    return tool;
  }
}
