// CC98 official REST API endpoints (read-only subset).
// Reference: https://github.com/Lucent-Snow/CC98-CLI (MIT) and ZJU-CC98/Forum.
const base = "https://api.cc98.org";
const oidc = "https://openid.cc98.org";

export const endpoints = {
  token: `${oidc}/connect/token`,
  me: `${base}/me`,
  index: `${base}/config/index`,
  allBoards: `${base}/Board/all`,
  board: (boardId: number) => `${base}/board/${boardId}`,
  boardTopics: (boardId: number, from: number, size: number) =>
    `${base}/board/${boardId}/topic?from=${from}&size=${size}`,
  boardBestTopics: (boardId: number, from: number, size: number) =>
    `${base}/topic/best/board/${boardId}?from=${from}&size=${size}`,
  topic: (topicId: number) => `${base}/topic/${topicId}`,
  topicPosts: (topicId: number, from: number, size: number) =>
    `${base}/Topic/${topicId}/post?from=${from}&size=${size}`,
  newTopics: (from: number, size: number) => `${base}/topic/new?from=${from}&size=${size}`,
  hotTopics: (range: "weekly" | "monthly" | "history") => `${base}/topic/hot-${range}`,
  search: (keyword: string, from: number, size: number) =>
    `${base}/topic/search?keyword=${encodeURIComponent(keyword)}&from=${from}&size=${size}`,
  userById: (userId: number) => `${base}/user/${userId}`,
  userByName: (name: string) => `${base}/user/name/${encodeURIComponent(name)}`,
  userRecentTopics: (userId: number, from: number, size: number) =>
    `${base}/user/${userId}/recent-topic?userid=${userId}&from=${from}&size=${size}`
} as const;
