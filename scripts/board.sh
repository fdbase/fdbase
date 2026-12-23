#!/usr/bin/env bash
# FDBase AI-Native Engineering Board (read-only GitHub status snapshot)
# Usage:
#   bash scripts/board.sh [--repo owner/repo] [--area storage] [--status blocked] [--md]
set -euo pipefail

REPO="${FDBASE_GH_REPO:-realchendahuang/fdbase}"
AREA_FILTER=""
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
    --status)
      STATUS_FILTER="${2:?--status requires a value}"
      shift 2
      ;;
    --md)
      MD_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--repo owner/repo] [--area <name>] [--status <name>] [--md]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: gh CLI is required. Install GitHub CLI and run 'gh auth login'." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "ERROR: gh CLI is not authenticated. Run 'gh auth login'." >&2
  exit 1
fi

ISSUES_JSON="$(gh issue list -R "$REPO" --state open --limit 100 --json number,title,labels,milestone,updatedAt,url)"
PRS_JSON="$(gh pr list -R "$REPO" --state open --limit 50 --json number,title,isDraft,labels,headRefName,updatedAt,url)"
MILESTONES_JSON="$(gh api "repos/$REPO/milestones?state=open&per_page=20" 2>/dev/null || echo '[]')"

python3 - "$REPO" "$AREA_FILTER" "$STATUS_FILTER" "$MD_MODE" "$ISSUES_JSON" "$PRS_JSON" "$MILESTONES_JSON" <<'PY'
import json
import sys

repo, area_filter, status_filter, md_mode_raw, issues_raw, prs_raw, ms_raw = sys.argv[1:8]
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
    if status_filter and f"status:{status_filter}" not in names:
        return False
    return True

filtered = [i for i in issues if matches(i)]

in_progress, blocked_or_wait, rfc_list, backlog = [], [], [], []
for item in filtered:
    names = set(label_names(item))
    if "status:blocked" in names or "status:waiting-reply" in names or "status:needs-human" in names:
        blocked_or_wait.append(item)
    elif "status:in-progress" in names:
        in_progress.append(item)
    elif "type:rfc" in names:
        rfc_list.append(item)
    else:
        backlog.append(item)

def prio_key(item):
    names = set(label_names(item))
    for idx, p in enumerate(("priority:P0", "priority:P1", "priority:P2")):
        if p in names:
            return (idx, item.get("number", 0))
    return (9, item.get("number", 0))

for bucket in (in_progress, blocked_or_wait, rfc_list, backlog):
    bucket.sort(key=prio_key)

def fmt_issue(item):
    num = item["number"]
    title = item["title"]
    names = [n for n in label_names(item) if n.startswith(("priority:", "area:", "status:", "wave:"))]
    tag_str = f" [{' · '.join(names)}]" if names else ""
    ms = (item.get("milestone") or {}).get("title", "")
    ms_str = f" ({ms.split(' · ')[0]})" if ms else ""
    if md_mode:
        return f"- [#{num}]({item['url']}) {title}{tag_str}{ms_str}"
    return f"  #{num:<4} {title}{tag_str}{ms_str}"

print(f"# FDBase Board · {repo}" if md_mode else f"=== FDBase Engineering Board ({repo}) ===")
if area_filter or status_filter:
    print(f"Filter: area={area_filter or '*'} status={status_filter or '*'}")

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

render_section("Needs Human / Blocked / Waiting", blocked_or_wait)
render_section("In Progress", in_progress)
render_section("Open RFCs / ADRs", rfc_list)
render_section("Ready / Backlog", backlog)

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
