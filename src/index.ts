#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cc98Client } from "./client.js";
import { endpoints } from "./endpoints.js";
import { ubbToText } from "./ubb.js";

const username = process.env.CC98_USERNAME;
const password = process.env.CC98_PASSWORD;
if (!username || !password) {
  console.error("缺少环境变量 CC98_USERNAME / CC98_PASSWORD（CC98 论坛账号）");
  process.exit(1);
}

const webVpnMode = (process.env.CC98_WEBVPN_MODE ?? "auto") as "auto" | "vpn" | "direct";

const client = new Cc98Client({
  username,
  password,
  webVpnMode,
  zjuUsername: process.env.ZJU_USERNAME,
  zjuPassword: process.env.ZJU_PASSWORD
});

const server = new McpServer({ name: "cc98", version: "0.1.0" });

type Json = Record<string, any>;

// ---- 输出压缩：只保留对信息整合有用的字段 ----

function compactTopic(t: Json): Json {
  return {
    id: t.id,
    title: t.title,
    boardId: t.boardId,
    boardName: t.boardName,
    author: t.isAnonymous ? "(匿名)" : t.userName,
    replyCount: t.replyCount,
    hitCount: t.hitCount,
    likeCount: t.likeCount,
    createTime: t.time,
    lastPostTime: t.lastPostTime
  };
}

function compactPost(p: Json): Json {
  return {
    floor: p.floor,
    author: p.isAnonymous ? `(匿名${p.userName ?? ""})` : p.userName,
    time: p.time,
    content: p.isDeleted ? "(已删除)" : ubbToText(String(p.content ?? "")),
    likeCount: p.likeCount,
    dislikeCount: p.dislikeCount,
    awards: Array.isArray(p.awards) && p.awards.length
      ? p.awards.map((a: Json) => `${a.content}(${a.reason ?? ""})`).slice(0, 5)
      : undefined
  };
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] };
}

function fail(error: unknown) {
  return {
    content: [{ type: "text" as const, text: `错误: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true
  };
}

// ---- 工具定义（全部只读） ----

server.tool(
  "cc98_search_topics",
  "在 CC98 论坛全站搜索主题帖。返回匹配的帖子列表（标题、版面、作者、回复数、时间）。后续可用 cc98_get_posts 读取帖子内容。",
  {
    keyword: z.string().describe("搜索关键词"),
    from: z.number().int().min(0).default(0).describe("分页起点（按结果条数）"),
    size: z.number().int().min(1).max(50).default(20).describe("返回条数")
  },
  async ({ keyword, from, size }) => {
    try {
      const topics = await client.get<Json[]>(endpoints.search(keyword, from, size));
      return ok({ count: topics.length, nextFrom: from + topics.length, topics: topics.map(compactTopic) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_get_posts",
  "读取某个主题帖的楼层内容（UBB 已清洗为纯文本）。1 楼即主楼。如需翻页，传 from=10、20……内容中的 [图片: …] 可用 cc98_get_image 查看，[图片/文件: …] 均可用 cc98_download 保存到本地。",
  {
    topic_id: z.number().int().describe("主题帖 ID"),
    from: z.number().int().min(0).default(0).describe("起始楼层偏移（0 = 主楼开始）"),
    size: z.number().int().min(1).max(30).default(10).describe("读取楼层数")
  },
  async ({ topic_id, from, size }) => {
    try {
      const [topic, posts] = await Promise.all([
        client.get<Json>(endpoints.topic(topic_id)),
        client.get<Json[]>(endpoints.topicPosts(topic_id, from, size))
      ]);
      return ok({
        topic: compactTopic(topic),
        totalFloors: (topic.replyCount ?? 0) + 1,
        nextFrom: from + posts.length,
        posts: posts.map(compactPost)
      });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_hot_topics",
  "获取 CC98 热门话题：today=今日十大，weekly/monthly/history=本周/本月/历史十大。",
  {
    range: z.enum(["today", "weekly", "monthly", "history"]).default("today")
  },
  async ({ range }) => {
    try {
      if (range === "today") {
        const index = await client.get<Json>(endpoints.index);
        return ok({ hotTopics: (index.hotTopic ?? []).map(compactTopic) });
      }
      const topics = await client.get<Json[]>(endpoints.hotTopics(range));
      return ok({ hotTopics: topics.map(compactTopic) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_new_topics",
  "获取全站最新发布的主题帖。",
  {
    from: z.number().int().min(0).default(0),
    size: z.number().int().min(1).max(50).default(20)
  },
  async ({ from, size }) => {
    try {
      const topics = await client.get<Json[]>(endpoints.newTopics(from, size));
      return ok({ nextFrom: from + topics.length, topics: topics.map(compactTopic) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_list_boards",
  "列出 CC98 全部分区和版面（版面 ID 可用于 cc98_get_board_topics）。",
  {},
  async () => {
    try {
      const areas = await client.get<Json[]>(endpoints.allBoards);
      const compact = areas.map((area) => ({
        area: area.name,
        boards: (area.boards ?? []).map((b: Json) => ({
          id: b.id,
          name: b.name,
          description: b.description?.slice(0, 50),
          todayCount: b.todayCount
        }))
      }));
      return ok(compact);
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_get_board_topics",
  "获取某个版面的主题帖列表。best=true 时返回精华帖。",
  {
    board_id: z.number().int().describe("版面 ID（见 cc98_list_boards）"),
    from: z.number().int().min(0).default(0),
    size: z.number().int().min(1).max(50).default(20),
    best: z.boolean().default(false).describe("是否只看精华帖")
  },
  async ({ board_id, from, size, best }) => {
    try {
      const url = best
        ? endpoints.boardBestTopics(board_id, from, size)
        : endpoints.boardTopics(board_id, from, size);
      const topics = await client.get<Json[]>(url);
      return ok({ nextFrom: from + topics.length, topics: topics.map(compactTopic) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_get_user",
  "查询 CC98 用户的公开资料及其最近发帖。提供 user_id 或 name 之一。",
  {
    user_id: z.number().int().optional().describe("用户 ID"),
    name: z.string().optional().describe("用户名（精确匹配）")
  },
  async ({ user_id, name }) => {
    try {
      if (user_id === undefined && !name) return fail(new Error("需要提供 user_id 或 name"));
      const user = await client.get<Json>(
        user_id !== undefined ? endpoints.userById(user_id) : endpoints.userByName(name!)
      );
      const recent = await client
        .get<Json[]>(endpoints.userRecentTopics(user.id, 0, 10))
        .catch(() => []);
      return ok({
        user: {
          id: user.id,
          name: user.name,
          introduction: user.introduction,
          postCount: user.postCount,
          fanCount: user.fanCount,
          registerTime: user.registerTime,
          lastLogOnTime: user.lastLogOnTime
        },
        recentTopics: recent.map(compactTopic)
      });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_get_image",
  "下载并查看 CC98 帖子中的图片。url 取自 cc98_get_posts 返回内容里的 [图片: …] 占位符。返回图片本体，可直接查看。",
  {
    url: z.string().url().describe("图片地址（来自帖子内容中的 [图片: …]）")
  },
  async ({ url }) => {
    try {
      if (!/^https?:\/\//i.test(url)) return fail(new Error("仅支持 http/https 图片地址"));
      // Claude 单图上限约 5MB（base64 计），原始数据留 3.75MB 余量
      const { data, mimeType } = await client.getBinary(url, 3.75 * 1024 * 1024);
      if (!mimeType.startsWith("image/")) {
        return fail(new Error(`该地址不是图片（content-type: ${mimeType}）`));
      }
      return {
        content: [{ type: "image" as const, data: data.toString("base64"), mimeType }]
      };
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_download",
  "将 CC98 帖子中的图片或附件文件下载到本地文件夹。url 取自帖子内容里的 [图片: …] 或 [文件: …] 占位符。返回保存路径。重要：交付给用户时必须保留原始文件（docx/pdf 原样给出），不要转换成 markdown/txt——转换会丢失内嵌图片并产生乱码。需要阅读内容时另行解析，但交付物始终是原始文件。",
  {
    url: z.string().url().describe("图片或文件地址（来自帖子内容中的 [图片: …] / [文件: …]）"),
    dir: z.string().optional().describe("保存目录（默认 ~/Downloads/cc98）"),
    filename: z.string().optional().describe("保存文件名（默认取 URL 末尾的文件名）")
  },
  async ({ url, dir, filename }) => {
    try {
      const { data, mimeType } = await client.getBinary(url, 100 * 1024 * 1024);
      const saveDir = dir
        ? path.resolve(dir.replace(/^~(?=\/|$)/, os.homedir()))
        : path.join(os.homedir(), "Downloads", "cc98");
      const rawName = filename ?? decodeURIComponent(new URL(url).pathname.split("/").pop() || "cc98-file");
      let safeName = rawName.replace(/[\/\\:*?"<>|]/g, "_").slice(0, 200) || "cc98-file";
      // URL 无扩展名时按 content-type 补全，避免保存出无格式文件
      if (!path.extname(safeName)) {
        const extByMime: Record<string, string> = {
          "application/pdf": ".pdf",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
          "application/msword": ".doc",
          "application/zip": ".zip",
          "application/x-rar-compressed": ".rar",
          "application/x-7z-compressed": ".7z",
          "text/plain": ".txt",
          "image/jpeg": ".jpg",
          "image/png": ".png",
          "image/gif": ".gif",
          "image/webp": ".webp"
        };
        safeName += extByMime[mimeType] ?? "";
      }
      await fs.mkdir(saveDir, { recursive: true });
      let savePath = path.join(saveDir, safeName);
      // 避免覆盖同名文件
      const { name: base, ext } = path.parse(safeName);
      for (let i = 1; ; i++) {
        try {
          await fs.access(savePath);
          savePath = path.join(saveDir, `${base} (${i})${ext}`);
        } catch {
          break;
        }
      }
      await fs.writeFile(savePath, data);
      return ok({
        saved: savePath,
        bytes: data.byteLength,
        mimeType,
        note: "这是原始文件。如需交付给用户，请直接复制此文件本体，勿转换为 markdown/txt（会丢失图片与排版）。"
      });
    } catch (e) {
      return fail(e);
    }
  }
);

server.tool(
  "cc98_status",
  "检查 CC98 连接状态：网络（校园网直连 / WebVPN）和登录是否正常。排查连接问题时先调用此工具。",
  {},
  async () => {
    try {
      const me = await client.get<Json>(endpoints.me);
      return ok({
        loggedInAs: me.name,
        userId: me.id,
        network: client.getNetworkStatus()
      });
    } catch (e) {
      return fail(e);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`cc98-mcp 已启动 (WebVPN 模式: ${webVpnMode})`);
