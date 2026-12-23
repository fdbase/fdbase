#!/usr/bin/env bash
# FDBase AI-Native Engineering Board & Swimlane State Machine Driver
#
# Read-only snapshot (default / `make board`):
#   bash scripts/board.sh [--repo owner/repo] [--area <name>] [--layer L1|L2|L3] [--status <name>] [--md]
#
# Multi-AI swimlane transitions (atomically syncs Issue labels + Project #3 swimlane + structured comment):
#   bash scripts/board.sh claim    <issue#> [--agent <id>] [--note "<plan>"]
#   bash scripts/board.sh review   <issue#> [--agent <id>] [--ref <sha/branch>] [--note "<verification>"]
#   bash scripts/board.sh block    <issue#> --reason "<upstream blocker>"
#   bash scripts/board.sh escalate <issue#> --reason "<2-round deadlock or L1 core options>"
#   bash scripts/board.sh done     <issue#> [--ref <sha/pr>] [--note "<evidence>"] [--close]
#   bash scripts/board.sh subissue <parent_issue#> <child_issue#>
set -euo pipefail

REPO="${FDBASE_GH_REPO:-realchendahuang/fdbase}"
PROJECT_OWNER="${FDBASE_GH_PROJECT_OWNER:-realchendahuang}"
PROJECT_NUM="${FDBASE_GH_PROJECT_NUM:-3}"

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: gh CLI is required. Install GitHub CLI and run 'gh auth login'." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "ERROR: gh CLI is not authenticated. Run 'gh auth login'." >&2
  exit 1
fi

SUBCMD="view"
if [ "$#" -gt 0 ]; then
  case "$1" in
    view|claim|review|block|escalate|done|subissue)
      SUBCMD="$1"
      shift
      ;;
  esac
fi

if [ "$SUBCMD" = "view" ]; then
  AREA_FILTER=""
  LAYER_FILTER=""
  STATUS_FILTER=""
  MD_MODE=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo)
        REPO="${2:?--repo requires owner/repo}"
        shift 2
        ;;
      --area)
        AREA_FILTER="${2:?--area requires a value}"
        shift 2
        ;;
      --layer)
        LAYER_FILTER="${2:?--layer requires L1, L2, or L3}"
        shift 2
        ;;
      --status)
        STATUS_FILTER="${2:?--status requires a value}"
        shift 2
        ;;
      --md)
        MD_MODE=1
        shift
        ;;
      -h|--help)
        sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
      *)
        echo "Unknown option: $1" >&2
        exit 1
        ;;
    esac
  done

  ISSUES_JSON="$(gh issue list -R "$REPO" --state open --limit 100 --json number,title,labels,milestone,updatedAt,url)"
  PRS_JSON="$(gh pr list -R "$REPO" --state open --limit 50 --json number,title,isDraft,labels,headRefName,updatedAt,url)"
  MILESTONES_JSON="$(gh api "repos/$REPO/milestones?state=open&per_page=20" 2>/dev/null || echo '[]')"

  python3 - "$REPO" "$AREA_FILTER" "$LAYER_FILTER" "$STATUS_FILTER" "$MD_MODE" "$ISSUES_JSON" "$PRS_JSON" "$MILESTONES_JSON" <<'PY'
import json
import sys

repo, area_filter, layer_filter, status_filter, md_mode_raw, issues_raw, prs_raw, ms_raw = sys.argv[1:9]
md_mode = md_mode_raw == "1"
issues = json.loads(issues_raw or "[]")
prs = json.loads(prs_raw or "[]")
milestones = json.loads(ms_raw or "[]")

def label_names(item):
    return [l.get("name", "") for l in item.get("labels", [])]

def matches(item):
    names = label_names(item)
    if area_filter and f"area:{area_filter}" not in names:
        return False
    if layer_filter:
        norm = layer_filter.upper()
        if not any(n.upper().startswith(f"LAYER:{norm}") for n in names):
            return False
    if status_filter and f"status:{status_filter}" not in names:
        return False
    return True

filtered = [i for i in issues if matches(i)]

needs_human, ai_review, in_progress, blocked, rfc_list, ready = [], [], [], [], [], []
for item in filtered:
    names = set(label_names(item))
    if "status:needs-human" in names:
        needs_human.append(item)
    elif "status:ai-review" in names:
        ai_review.append(item)
    elif "status:in-progress" in names:
        in_progress.append(item)
    elif "status:blocked" in names or "status:waiting-reply" in names:
        blocked.append(item)
    elif "type:rfc" in names:
        rfc_list.append(item)
    else:
        ready.append(item)

def prio_key(item):
    names = set(label_names(item))
    for idx, p in enumerate(("priority:P0", "priority:P1", "priority:P2")):
        if p in names:
            return (idx, item.get("number", 0))
    return (9, item.get("number", 0))

for bucket in (needs_human, ai_review, in_progress, blocked, rfc_list, ready):
    bucket.sort(key=prio_key)

def fmt_issue(item):
    num = item["number"]
    title = item["title"]
    prefixes = ("layer:", "priority:", "area:", "status:", "wave:")
    names = [n for n in label_names(item) if n.startswith(prefixes)]
    names.sort(key=lambda x: next((i for i, p in enumerate(prefixes) if x.startswith(p)), 99))
    tag_str = f" [{' · '.join(names)}]" if names else ""
    ms = (item.get("milestone") or {}).get("title", "")
    ms_str = f" ({ms.split(' · ')[0]})" if ms else ""
    if md_mode:
        return f"- [#{num}]({item['url']}) {title}{tag_str}{ms_str}"
    return f"  #{num:<4} {title}{tag_str}{ms_str}"

print(f"# FDBase Board · {repo}" if md_mode else f"=== FDBase AI-Native Engineering Board ({repo}) ===")
if area_filter or layer_filter or status_filter:
    print(f"Filter: layer={layer_filter or '*'} area={area_filter or '*'} status={status_filter or '*'}")

print("\n## Milestones" if md_mode else "\n[Milestones]")
if not milestones:
    print("  (none)")
else:
    for m in milestones:
        open_c = m.get("open_issues", 0)
        closed_c = m.get("closed_issues", 0)
        total = open_c + closed_c
        pct = int((closed_c / total) * 100) if total else 0
        line = f"{m['title']} — {closed_c}/{total} closed ({pct}%)"
        print(f"- {line}" if md_mode else f"  {line}")

def render_section(heading, items):
    print(f"\n## {heading} ({len(items)})" if md_mode else f"\n[{heading} ({len(items)})]")
    if not items:
        print("  (none)")
        return
    for it in items:
        print(fmt_issue(it))

render_section("Swimlane: Needs Human (Maintainer Decision Queue)", needs_human)
render_section("Swimlane: AI Review (Independent Cross-Review)", ai_review)
render_section("Swimlane: In Progress (Claimed & Active)", in_progress)
render_section("Swimlane: Blocked / Waiting", blocked)
render_section("Open RFCs / ADRs", rfc_list)
render_section("Swimlane: Ready (TDD Backlog)", ready)

print(f"\n## Open Pull Requests ({len(prs)})" if md_mode else f"\n[Open Pull Requests ({len(prs)})]")
if not prs:
    print("  (none)")
else:
    for pr in prs:
        draft = " [DRAFT]" if pr.get("isDraft") else ""
        if md_mode:
            print(f"- [#{pr['number']}]({pr['url']}){draft} {pr['title']} (`{pr['headRefName']}`)")
        else:
            print(f"  PR #{pr['number']:<4}{draft} {pr['title']} ({pr['headRefName']})")
PY
  exit 0
fi

if [ "$SUBCMD" = "subissue" ]; then
  PARENT_NUM="${1:?subissue requires <parent_issue#> <child_issue#>}"
  CHILD_NUM="${2:?subissue requires <parent_issue#> <child_issue#>}"
  python3 - "$REPO" "$PARENT_NUM" "$CHILD_NUM" <<'PY'
import json
import subprocess
import sys

repo, parent_num, child_num = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
owner, name = repo.split("/", 1)

def gql(query: str, variables: dict, extra_headers: list[str] | None = None) -> dict:
    cmd = ["gh", "api", "graphql"]
    for h in extra_headers or []:
        cmd.extend(["-H", h])
    cmd.extend(["--input", "-"])
    res = subprocess.run(
        cmd,
        input=json.dumps({"query": query, "variables": variables}).encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    out = json.loads(res.stdout.decode("utf-8"))
    if "errors" in out:
        raise RuntimeError(json.dumps(out["errors"], ensure_ascii=False))
    return out["data"]

ids = gql(
    """
    query($owner: String!, $name: String!, $p: Int!, $c: Int!) {
      repository(owner: $owner, name: $name) {
        parent: issue(number: $p) { id number title }
        child: issue(number: $c) { id number title }
      }
    }
    """,
    {"owner": owner, "name": name, "p": parent_num, "c": child_num},
)["repository"]

if not ids["parent"] or not ids["child"]:
    raise SystemExit(f"Could not resolve issue #{parent_num} or #{child_num} in {repo}")

gql(
    """
    mutation($parentId: ID!, $childId: ID!) {
      addSubIssue(input: { issueId: $parentId, subIssueId: $childId, replaceParent: true }) {
        issue { number }
        subIssue { number }
      }
    }
    """,
    {"parentId": ids["parent"]["id"], "childId": ids["child"]["id"]},
    extra_headers=["GraphQL-Features: sub_issues"],
)
print(f"Linked sub-issue #{child_num} under parent #{parent_num}.")
PY
  exit 0
fi

# State transition commands: claim | review | block | escalate | done
ISSUE_NUM="${1:?$SUBCMD requires <issue#>}"
shift
ISSUE_NUM="${ISSUE_NUM#\#}"

AGENT_NAME="${FDBASE_AGENT_NAME:-local-ai}"
REF_VAL=""
NOTE_VAL=""
REASON_VAL=""
CLOSE_ISSUE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      REPO="${2:?--repo requires owner/repo}"
      shift 2
      ;;
    --agent)
      AGENT_NAME="${2:?--agent requires an agent identifier}"
      shift 2
      ;;
    --ref)
      REF_VAL="${2:?--ref requires a commit SHA, branch, or PR}"
      shift 2
      ;;
    --note)
      NOTE_VAL="${2:?--note requires text}"
      shift 2
      ;;
    --reason)
      REASON_VAL="${2:?--reason requires text}"
      shift 2
      ;;
    --close)
      CLOSE_ISSUE=1
      shift
      ;;
    *)
      echo "Unknown option for $SUBCMD: $1" >&2
      exit 1
      ;;
  esac
done

python3 - "$SUBCMD" "$REPO" "$PROJECT_OWNER" "$PROJECT_NUM" "$ISSUE_NUM" "$AGENT_NAME" "$REF_VAL" "$NOTE_VAL" "$REASON_VAL" "$CLOSE_ISSUE" <<'PY'
import json
import subprocess
import sys

(
    subcmd,
    repo,
    proj_owner,
    proj_num_str,
    issue_num_str,
    agent_name,
    ref_val,
    note_val,
    reason_val,
    close_raw,
) = sys.argv[1:11]
proj_num = int(proj_num_str)
issue_num = int(issue_num_str)
close_issue = close_raw == "1"

ALL_STATUS_LABELS = [
    "status:in-progress",
    "status:ai-review",
    "status:blocked",
    "status:waiting-reply",
    "status:needs-human",
]

TRANSITIONS = {
    "claim": ("status:in-progress", "In Progress", agent_name),
    "review": ("status:ai-review", "AI Review", f"awaiting-reviewer (author: {agent_name})"),
    "block": ("status:blocked", "Blocked", agent_name),
    "escalate": ("status:needs-human", "Needs Human", "maintainer-decision"),
    "done": ("", "Done", ""),
}

target_label, target_swimlane, active_agent_text = TRANSITIONS[subcmd]

if subcmd in ("block", "escalate") and not (reason_val or note_val):
    raise SystemExit(f"ERROR: '{subcmd}' requires --reason \"...\"")

# 1. Inspect current issue labels & URL
issue_raw = subprocess.check_output(
    ["gh", "issue", "view", str(issue_num), "-R", repo, "--json", "id,number,title,url,labels"]
)
issue_info = json.loads(issue_raw.decode("utf-8"))
existing_labels = {l["name"] for l in issue_info.get("labels", [])}

edit_cmd = ["gh", "issue", "edit", str(issue_num), "-R", repo]
changed_labels = False
for old_lbl in ALL_STATUS_LABELS:
    if old_lbl in existing_labels and old_lbl != target_label:
        edit_cmd.extend(["--remove-label", old_lbl])
        changed_labels = True
if target_label and target_label not in existing_labels:
    edit_cmd.extend(["--add-label", target_label])
    changed_labels = True
if changed_labels:
    subprocess.run(edit_cmd, stdout=subprocess.DEVNULL, check=True)

# 2. Sync Project v2 item Status swimlane & Active Agent field
def gql(query: str, variables: dict) -> dict:
    res = subprocess.run(
        ["gh", "api", "graphql", "--input", "-"],
        input=json.dumps({"query": query, "variables": variables}).encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    out = json.loads(res.stdout.decode("utf-8"))
    if "errors" in out:
        raise RuntimeError(json.dumps(out["errors"], ensure_ascii=False))
    return out["data"]

proj_data = gql(
    """
    query($login: String!, $num: Int!) {
      user(login: $login) {
        projectV2(number: $num) {
          id
          fields(first: 30) {
            nodes {
              __typename
              ... on ProjectV2Field { id name }
              ... on ProjectV2SingleSelectField { id name options { id name } }
            }
          }
        }
      }
    }
    """,
    {"login": proj_owner, "num": proj_num},
)["user"]["projectV2"]

if proj_data:
    project_id = proj_data["id"]
    item_res = gql(
        """
        mutation($projectId: ID!, $contentId: ID!) {
          addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
            item { id }
          }
        }
        """,
        {"projectId": project_id, "contentId": issue_info["id"]},
    )
    item_id = item_res["addProjectV2ItemById"]["item"]["id"]
    fields = {f["name"]: f for f in proj_data["fields"]["nodes"] if "name" in f}

    if "Status" in fields:
        opts = {o["name"]: o["id"] for o in fields["Status"].get("options", [])}
        if target_swimlane in opts:
            gql(
                """
                mutation($input: UpdateProjectV2ItemFieldValueInput!) {
                  updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
                }
                """,
                {
                    "input": {
                        "projectId": project_id,
                        "itemId": item_id,
                        "fieldId": fields["Status"]["id"],
                        "value": {"singleSelectOptionId": opts[target_swimlane]},
                    }
                },
            )
    if "Active Agent" in fields:
        if active_agent_text:
            gql(
                """
                mutation($input: UpdateProjectV2ItemFieldValueInput!) {
                  updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
                }
                """,
                {
                    "input": {
                        "projectId": project_id,
                        "itemId": item_id,
                        "fieldId": fields["Active Agent"]["id"],
                        "value": {"text": active_agent_text},
                    }
                },
            )
        else:
            gql(
                """
                mutation($input: ClearProjectV2ItemFieldValueInput!) {
                  clearProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
                }
                """,
                {
                    "input": {
                        "projectId": project_id,
                        "itemId": item_id,
                        "fieldId": fields["Active Agent"]["id"],
                    }
                },
            )

# 3. Post structured audit/handoff comment
detail = reason_val or note_val
ref_line = f"\n**Refs**: `{ref_val}`" if ref_val else ""
comment_body = ""
if subcmd == "claim":
    plan_txt = detail or "Claimed for TDD implementation in isolated context."
    comment_body = f"<!-- ai-handoff -->\n**Ack (`{agent_name}`)**: Moved to **In Progress** swimlane.\n**Plan**: {plan_txt}{ref_line}"
elif subcmd == "review":
    ver_txt = detail or "Local TDD & architecture gates green; requesting independent AI cross-review."
    comment_body = (
        f"<!-- ai-handoff -->\n**Need**: Independent AI Reviewer (fresh context — author `{agent_name}` does not self-review)\n"
        f"**Why**: Implementation ready for adversarial verification against 3-tier constitution & acceptance criteria\n"
        f"**Verification**: {ver_txt}{ref_line}\n**Urgency**: normal"
    )
elif subcmd == "block":
    comment_body = f"<!-- ai-handoff -->\n**Blocked (`{agent_name}`)**: {detail}{ref_line}"
elif subcmd == "escalate":
    comment_body = (
        f"<!-- ai-handoff -->\n**Escalated to Maintainer (`Needs Human`)**:\n"
        f"**Reason / Options**: {detail}{ref_line}\n**Urgency**: blocking"
    )
elif subcmd == "done":
    ev_txt = detail or "All acceptance criteria and automated gates verified."
    comment_body = f"<!-- ai-handoff -->\n**Done**: Moved to **Done** swimlane.\n**Evidence**: {ev_txt}{ref_line}"

if comment_body:
    subprocess.run(
        ["gh", "issue", "comment", str(issue_num), "-R", repo, "--body", comment_body],
        stdout=subprocess.DEVNULL,
        check=True,
    )

if subcmd == "done" and close_issue:
    subprocess.run(
        ["gh", "issue", "close", str(issue_num), "-R", repo, "--reason", "completed"],
        stdout=subprocess.DEVNULL,
        check=True,
    )

print(
    f"[OK] Issue #{issue_num} -> Swimlane '{target_swimlane}'"
    + (f" (label={target_label})" if target_label else "")
    + (", closed." if (subcmd == "done" and close_issue) else ".")
)
PY
