"""Build a controlled multi-field tag library (mcp_tags, specific_tags, broad_tags) for LocalMcpHub."""
import json
import re
from collections import Counter
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parent
SKILLS_PATH = ROOT / "skills.json"
OUT_PATH = ROOT / "tags.json"

META_STOPWORDS = {
    "skill", "skills", "tool", "tools", "mcp", "agent", "agents", "claude", "codex",
    "cursor", "gemini", "prompt", "prompts", "github", "markdown", "example", "examples",
    "workflow", "workflows", "guide", "best", "practices", "practice", "use", "when",
    "user", "asks", "using", "help", "code", "file", "files", "project", "app", "data",
}

AMBIGUOUS_SHORT = {"go", "c", "r", "post", "next", "express", "rest", "flow", "box", "ui", "ai", "ts", "js"}

BROAD_RULES = {
    "frontend": [r"\bfrontend\b", r"\bfront-end\b", r"\breact\b", r"\bvue\b", r"\bsvelte\b", r"\bnext\.?js\b", r"\btailwind\b", r"\bcss\b", r"\bhtml\b", r"\bshadcn\b", r"\bdom\b", r"前端"],
    "animation": [r"\banimation\b", r"\banimations\b", r"\bmotion\b", r"\bgsap\b", r"\bframer\b", r"\blottie\b", r"\bkeyframe\b", r"\bremotion\b", r"\bthree\.?js\b", r"\bwebgl\b", r"\bglsl\b", r"\bshader\b", r"动画", r"动效"],
    "backend": [r"\bbackend\b", r"\bback-end\b", r"\bfastapi\b", r"\bdjango\b", r"\bexpress\.?js\b", r"\bspring\b", r"\bgrpc\b", r"\bmicroservice\b", r"\bwebhook\b", r"\bapi\s+server\b", r"后端", r"微服务"],
    "database": [r"\bdatabase\b", r"\bpostgres(?:ql)?\b", r"\bmysql\b", r"\bsqlite\b", r"\bredis\b", r"\bmongodb\b", r"\bdbml\b", r"\bprisma\b", r"\bdrizzle\b", r"\bsql\b", r"数据库"],
    "devops": [r"\bdevops\b", r"\bdocker\b", r"\bkubernetes\b", r"\bk8s\b", r"\bterraform\b", r"\bansible\b", r"\bci/cd\b", r"\bhelm\b", r"\bnginx\b", r"容器", r"部署"],
    "writing": [r"\bcopywriting\b", r"\bhumanizer\b", r"\bprose\b", r"\bmanuscript\b", r"\beditorial\b", r"\bacademic\s+writing\b", r"\bpaper\b", r"\bessay\b", r"\barticle\b", r"写作", r"润色", r"论文"],
    "security": [r"\bcybersecurity\b", r"\bpentest\b", r"\bvulnerability\b", r"\bexploit\b", r"\bmalware\b", r"\bmitre\b", r"\bowasp\b", r"\breverse\s+engineering\b", r"\bsqli\b", r"\bxss\b", r"安全", r"渗透"],
    "testing": [r"\bplaywright\b", r"\bvitest\b", r"\bjest\b", r"\bpytest\b", r"\be2e\b", r"\bunit\s+test\b", r"\bregression\b", r"测试"],
    "design": [r"\bui/ux\b", r"\bfigma\b", r"\btypography\b", r"\bcolor\s+palette\b", r"\bwireframe\b", r"\blayout\b", r"\bsvg\b", r"设计", r"排版"],
    "visualization": [r"\becharts\b", r"\bantv\b", r"\bmermaid\b", r"\bchart\b", r"\bdiagram\b", r"\bplot\b", r"\bplotly\b", r"\bd3\.?js\b", r"图表", r"可视化"],
    "media": [r"\bffmpeg\b", r"\bcomfyui\b", r"\bvideo\b", r"\baudio\b", r"\bsubtitle\b", r"\bsrt\b", r"\bimage\s+generation\b", r"视频", r"剪辑"],
    "office": [r"\bpdf\b", r"\bdocx\b", r"\bxlsx\b", r"\bpptx\b", r"\bspreadsheet\b", r"\bslide\b", r"表格", r"幻灯片"],
}

SPECIFIC_RULES = {
    "gsap": ([r"\bgsap\b", r"\bscrolltrigger\b", r"\bgreensock\b"], ["动画", "动效"]),
    "threejs": ([r"\bthree\.?js\b", r"\bgltf\b", r"\br3f\b"], ["3d", "webgl"]),
    "webgl": ([r"\bwebgl\b", r"\bglsl\b", r"\bshader\b"], ["着色器", "图形"]),
    "framer-motion": ([r"\bframer[- ]motion\b", r"\bmotion\.dev\b"], ["react动画", "动效"]),
    "remotion": ([r"\bremotion\b"], ["视频生成", "动效视频"]),
    "css-animation": ([r"\bcss\s+animation\b", r"\bkeyframes\b", r"\bmicro-?interaction\b"], ["css动画", "微交互"]),
    "lottie": ([r"\blottie\b"], ["矢量动画"]),
    "svg": ([r"\bsvg\b"], ["矢量图"]),
    "tailwind": ([r"\btailwind\b", r"\btailwindcss\b"], ["样式", "原子css"]),
    "shadcn": ([r"\bshadcn\b"], ["组件库", "ui组件"]),
    "react": ([r"\breact\b", r"\breactjs\b", r"\bjsx\b", r"\btsx\b"], ["前端框架"]),
    "vue": ([r"\bvue\s*3?\b", r"\bvuejs\b", r"\belement[- ]plus\b", r"\bnuxt\b"], ["前端框架"]),
    "svelte": ([r"\bsvelte\b", r"\bsveltekit\b"], ["前端框架"]),
    "nextjs": ([r"\bnext\.?js\b", r"\bapp\s+router\b"], ["全栈框架"]),
    "typescript": ([r"\btypescript\b"], ["类型系统"]),
    "playwright": ([r"\bplaywright\b"], ["浏览器自动化", "e2e测试"]),
    "chrome-devtools": ([r"\bdevtools\b", r"\bpuppeteer\b"], ["浏览器调试"]),
    "echarts": ([r"\becharts\b"], ["图表", "可视化"]),
    "antv": ([r"\bantv\b", r"\bg2\b"], ["图表", "可视化"]),
    "mermaid": ([r"\bmermaid\b"], ["流程图", "架构图"]),
    "postgresql": ([r"\bpostgres\b", r"\bpostgresql\b", r"\bpgvector\b"], ["数据库", "关系型数据库"]),
    "mysql": ([r"\bmysql\b", r"\bvitess\b"], ["数据库"]),
    "sqlite": ([r"\bsqlite\b", r"\bfts5\b"], ["嵌入式数据库"]),
    "redis": ([r"\bredis\b", r"\bupstash\b"], ["缓存"]),
    "mongodb": ([r"\bmongodb\b", r"\bmongoose\b"], ["文档数据库"]),
    "dbml": ([r"\bdbml\b", r"\bschema\s+diagram\b"], ["表结构", "数据库设计"]),
    "prisma": ([r"\bprisma\b"], ["orm"]),
    "graphql": ([r"\bgraphql\b"], ["接口查询"]),
    "grpc": ([r"\bgrpc\b", r"\bprotobuf\b"], ["rpc"]),
    "fastapi": ([r"\bfastapi\b"], ["python后端"]),
    "django": ([r"\bdjango\b"], ["python后端"]),
    "docker": ([r"\bdocker\b", r"\bdockerfile\b", r"\bcompose\b"], ["容器"]),
    "kubernetes": ([r"\bkubernetes\b", r"\bk8s\b", r"\bhelm\b", r"\bpod\b"], ["容器编排"]),
    "terraform": ([r"\bterraform\b"], ["iac", "基础设施"]),
    "golang": ([r"\bgolang\b", r"\bgo\.mod\b"], ["go语言"]),
    "rust": ([r"\brust\b", r"\bcargo\b", r"\btokio\b"], ["rust语言"]),
    "python": ([r"\bpython\b", r"\bpytest\b", r"\bpydantic\b"], ["python"]),
    "cybersecurity": ([r"\bcybersecurity\b", r"\bmitre\b", r"\bowasp\b", r"\bpentest\b"], ["网络安全", "渗透测试"]),
    "humanizer": ([r"\bhumanizer\b", r"\bai[- ]sounding\b", r"\bde-?ai\b"], ["去ai味", "文本润色"]),
    "copywriting": ([r"\bcopywriting\b", r"\bseo\b", r"\bconversion\b"], ["文案", "营销写作"]),
    "academic": ([r"\bacademic\b", r"\bliterature\s+review\b", r"\bmanuscript\b", r"\bpeer\s+review\b"], ["学术论文", "科研写作"]),
    "pdf": ([r"\bpdf\b", r"\bpypdf\b", r"\bpdfplumber\b"], ["pdf处理"]),
    "docx": ([r"\bdocx\b", r"\bword\s+document\b"], ["word文档"]),
    "xlsx": ([r"\bxlsx\b", r"\bexcel\b", r"\bspreadsheet\b"], ["excel表格"]),
    "pptx": ([r"\bpptx\b", r"\bpowerpoint\b", r"\bslide\s+deck\b"], ["ppt幻灯片"]),
    "comfyui": ([r"\bcomfyui\b", r"\bstable\s+diffusion\b"], ["文生图", "工作流"]),
    "ffmpeg": ([r"\bffmpeg\b"], ["音视频处理"]),
}

MCP_SKILL_REFS = {
    "playwright": [r"\bplaywright\b", r"\bbrowser_navigate\b", r"\bbrowser_snapshot\b"],
    "context7": [r"\bcontext7\b", r"\bresolve-library-id\b", r"\bquery-docs\b"],
    "tailwind": [r"\btailwindcss-mcp\b", r"\bget_tailwind_colors\b", r"\bget_tailwind_utilities\b"],
    "shadcn-ui": [r"\bshadcn-ui\b", r"\bget_component_demo\b"],
    "shadcn": [r"\bshadcn\b"],
    "echarts": [r"\becharts\b", r"\bgenerate_echarts\b"],
    "antv-chart": [r"\bantv\b", r"\bgenerate_area_chart\b"],
    "mermaid": [r"\bmermaid\b", r"\bgenerate_mermaid_diagram\b"],
    "schemasketch": [r"\bschemasketch\b", r"\bdbml\b", r"\bvalidate_dbml\b"],
    "chrome-devtools": [r"\bchrome-devtools\b", r"\bevaluate_script\b"],
    "comfyui": [r"\bcomfyui\b"],
    "framecraft": [r"\bframecraft\b"],
    "docker": [r"\bdocker\b"],
    "memory": [r"\bknowledge\s+graph\b", r"\bcreate_entities\b"],
    "sequential-thinking": [r"\bsequential[- ]thinking\b"],
}

NEGATION_RE = re.compile(r"\b(?:without|unlike|instead\s+of|not\s+for|no|avoid|never\s+use)\s+([a-z0-9._-]+)", re.I)
CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```", re.M)
INSTALL_SECTION_RE = re.compile(r"(?im)^#{1,3}\s*(?:installation|install|prerequisites|setup|requirements)\b[\s\S]*?(?=^#{1,3}\s|\Z)")


def clean_zone(raw_text: str) -> tuple[str, str]:
    body = re.sub(r"^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)", "", raw_text.lstrip("\ufeff"))
    body = CODE_BLOCK_RE.sub(" ", body)
    body = INSTALL_SECTION_RE.sub(" ", body)
    lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    headings = " ".join(ln for ln in lines[:12] if ln.startswith("#"))
    intro = " ".join(lines[:15])[:700]
    return headings.lower(), intro.lower()


def extract_skill_tags(entry: dict) -> dict:
    skill_path = ROOT / Path(entry["file"]).expanduser()
    raw = skill_path.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")
    front_m = re.match(r"^---\s*\r?\n([\s\S]*?)\r?\n---", raw)
    meta = {}
    if front_m:
        try:
            loaded = yaml.safe_load(front_m.group(1))
            if isinstance(loaded, dict):
                meta = loaded
        except Exception:
            pass
    name = str(meta.get("name") or skill_path.parent.name).strip()
    desc = str(meta.get("description") or "").strip()
    headings, intro = clean_zone(raw)
    zone_text = f"{name.lower()} {desc.lower()} {headings} {intro}"
    negated = {m.group(1).lower() for m in NEGATION_RE.finditer(zone_text)}

    name_tokens = {t.lower() for t in re.split(r"[^a-zA-Z0-9\u4e00-\u9fff]+", name) if t}

    specific = []
    for tag, (patterns, synonyms) in SPECIFIC_RULES.items():
        if tag in negated:
            continue
        matched = False
        if tag in name_tokens:
            matched = True
        elif tag not in AMBIGUOUS_SHORT:
            matched = any(re.search(p, zone_text, re.I) for p in patterns)
        else:
            matched = any(re.search(p, zone_text, re.I) for p in patterns)
        if matched:
            specific.append(tag)
            for s in synonyms:
                if len(specific) < 10 and s not in specific:
                    specific.append(s)
        if len(specific) >= 10:
            break

    broad = []
    for btag, patterns in BROAD_RULES.items():
        if btag in negated:
            continue
        if btag in name_tokens or any(re.search(p, zone_text, re.I) for p in patterns):
            broad.append(btag)
        if len(broad) >= 3:
            break

    mcp_tags = []
    title_and_name = f"{name.lower()} {headings}"
    for srv, patterns in MCP_SKILL_REFS.items():
        if any(re.search(p, title_and_name, re.I) for p in patterns) or sum(
            len(re.findall(p, zone_text, re.I)) for p in patterns
        ) >= 2:
            mcp_tags.append(f"mcp:{srv}")

    # Clean aliases: remove noisy repo prefixes and stopwords
    clean_aliases = []
    for a in entry.get("aliases", []):
        al = a.lower().strip()
        if al in {"codex", "agents", "gemini"} or al.startswith("github:") or al in META_STOPWORDS:
            continue
        if al not in clean_aliases:
            clean_aliases.append(al)

    return {
        "name": name,
        "mcp_tags": mcp_tags[:4],
        "specific_tags": specific[:10],
        "broad_tags": broad[:3],
        "aliases": clean_aliases[:4],
    }


def main():
    skills = json.loads(SKILLS_PATH.read_text(encoding="utf-8"))
    skill_tags = {}
    df_counter = Counter()

    for entry in skills:
        info = extract_skill_tags(entry)
        name = info["name"]
        skill_tags[name] = {
            "mcp_tags": info["mcp_tags"],
            "specific_tags": info["specific_tags"],
            "broad_tags": info["broad_tags"],
            "aliases": info["aliases"],
        }
        for t in set(info["mcp_tags"] + info["specific_tags"] + info["broad_tags"]):
            df_counter[t] += 1

    # Server-level default tags for all 36 MCP servers (applied automatically in registry.ts)
    server_tags = {
        "context7": {"mcp_tags": ["mcp:context7"], "specific_tags": ["docs", "library-docs", "文档检索"], "broad_tags": ["frontend", "backend"]},
        "playwright": {"mcp_tags": ["mcp:playwright"], "specific_tags": ["playwright", "browser", "e2e", "浏览器自动化"], "broad_tags": ["frontend", "testing"]},
        "chrome-devtools": {"mcp_tags": ["mcp:chrome-devtools"], "specific_tags": ["chrome-devtools", "debug", "network", "performance", "浏览器调试"], "broad_tags": ["frontend", "testing"]},
        "shadcn": {"mcp_tags": ["mcp:shadcn"], "specific_tags": ["shadcn", "react", "ui", "组件库"], "broad_tags": ["frontend", "design"]},
        "shadcn-ui": {"mcp_tags": ["mcp:shadcn-ui"], "specific_tags": ["shadcn", "react", "vue", "svelte", "组件库"], "broad_tags": ["frontend", "design"]},
        "tailwind": {"mcp_tags": ["mcp:tailwind"], "specific_tags": ["tailwind", "css", "colors", "样式"], "broad_tags": ["frontend", "design"]},
        "antv-chart": {"mcp_tags": ["mcp:antv-chart"], "specific_tags": ["antv", "chart", "图表", "可视化"], "broad_tags": ["visualization", "frontend"]},
        "echarts": {"mcp_tags": ["mcp:echarts"], "specific_tags": ["echarts", "chart", "图表", "可视化"], "broad_tags": ["visualization", "frontend"]},
        "mermaid": {"mcp_tags": ["mcp:mermaid"], "specific_tags": ["mermaid", "diagram", "流程图", "架构图"], "broad_tags": ["visualization", "design"]},
        "schemasketch": {"mcp_tags": ["mcp:schemasketch"], "specific_tags": ["dbml", "sql", "schema", "diagram", "数据库设计"], "broad_tags": ["database", "backend"]},
        "docker": {"mcp_tags": ["mcp:docker"], "specific_tags": ["docker", "container", "容器"], "broad_tags": ["devops", "backend"]},
        "memory": {"mcp_tags": ["mcp:memory"], "specific_tags": ["knowledge-graph", "memory", "记忆"], "broad_tags": ["backend"]},
        "sequential-thinking": {"mcp_tags": ["mcp:sequential-thinking"], "specific_tags": ["reasoning", "thinking", "推理"], "broad_tags": []},
        "seqthinking-tools": {"mcp_tags": ["mcp:seqthinking-tools"], "specific_tags": ["reasoning", "tool-routing", "推理"], "broad_tags": []},
        "filesystem": {"mcp_tags": ["mcp:filesystem"], "specific_tags": ["file", "directory", "文件读写"], "broad_tags": ["backend"]},
        "desktop-commander": {"mcp_tags": ["mcp:desktop-commander"], "specific_tags": ["terminal", "process", "file", "终端"], "broad_tags": ["devops", "backend"]},
        "fetch": {"mcp_tags": ["mcp:fetch"], "specific_tags": ["http", "scrape", "youtube", "网页抓取"], "broad_tags": ["backend"]},
        "frontend": {"mcp_tags": ["mcp:frontend"], "specific_tags": ["css", "html", "tailwind", "accessibility", "前端"], "broad_tags": ["frontend", "design"]},
        "backend": {"mcp_tags": ["mcp:backend"], "specific_tags": ["api", "sql", "jwt", "http", "healthcheck", "后端"], "broad_tags": ["backend", "database"]},
        "writing": {"mcp_tags": ["mcp:writing"], "specific_tags": ["markdown", "prose", "readability", "写作", "润色"], "broad_tags": ["writing"]},
        "comfyui": {"mcp_tags": ["mcp:comfyui"], "specific_tags": ["comfyui", "workflow", "image", "文生图"], "broad_tags": ["media", "design"]},
        "framecraft": {"mcp_tags": ["mcp:framecraft"], "specific_tags": ["video", "timeline", "remotion", "视频剪辑"], "broad_tags": ["media", "animation"]},
    }

    payload = {
        "version": 1,
        "skillCount": len(skill_tags),
        "serverTags": server_tags,
        "skillTags": skill_tags,
    }
    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote tags for {len(skill_tags)} skills + {len(server_tags)} servers to {OUT_PATH}")
    print("\n=== DF Top-50 Tags (Total skills =", len(skills), ") ===")
    for tag, count in df_counter.most_common(50):
        pct = count * 100.0 / max(1, len(skills))
        flag = " [>5%!]" if pct > 5.0 else ""
        print(f"  {tag:24s} {count:5d} ({pct:5.2f}%){flag}")


if __name__ == "__main__":
    main()
