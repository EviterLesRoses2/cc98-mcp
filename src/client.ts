import { endpoints } from "./endpoints.js";
import { WebVpnService } from "./webvpn.js";

// Public password-grant client used by all third-party CC98 clients
// (same credentials as CC98-CLI / CC98-Desktop).
const CLIENT_ID = "9a1fd200-8687-44b1-4c20-08d50a96e5cd";
const CLIENT_SECRET = "8b53f727-08e2-4509-8857-e34bf92b27f2";

export interface ClientConfig {
  username: string;
  password: string;
  /** auto: 校外自动启用 WebVPN; vpn: 强制; direct: 禁用 */
  webVpnMode: "auto" | "vpn" | "direct";
  zjuUsername?: string;
  zjuPassword?: string;
}

interface TokenState {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export class Cc98Client {
  private token: TokenState | null = null;
  private webVpn = new WebVpnService();
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(private config: ClientConfig) {}

  /** 首次请求时初始化网络（WebVPN 检测/登录），并发安全 */
  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.initNetwork().finally(() => {
        this.initialized = true;
      });
    }
    return this.initPromise;
  }

  private async initNetwork(): Promise<void> {
    const mode = this.config.webVpnMode;
    if (mode === "direct") return;

    if (mode === "auto") {
      // 直接探测 API 可达性（CC98 有公网 IPv6，校外也可能直连成功）
      if (await this.probeDirect()) return;
    }

    // 需要 WebVPN
    if (!this.config.zjuUsername || !this.config.zjuPassword) {
      throw new Error(
        "当前不在浙大校园网且未配置 WebVPN 凭据。请设置 ZJU_USERNAME / ZJU_PASSWORD 环境变量，或连接 RVPN 后重试。"
      );
    }
    this.webVpn.enabled = true;
    let result = await this.webVpn.login(this.config.zjuUsername, this.config.zjuPassword);
    if (!result.success && result.needConfirm) {
      result = await this.webVpn.confirmLogin();
    }
    if (!result.success) {
      throw new Error(`WebVPN 登录失败: ${result.message ?? "未知错误"}${result.needCaptcha ? "（需要验证码，请先在浏览器登录一次 webvpn.zju.edu.cn）" : ""}`);
    }
  }

  private async probeDirect(): Promise<boolean> {
    try {
      const response = await fetch(endpoints.me, { signal: AbortSignal.timeout(5000) });
      return response.status > 0; // 任何 HTTP 响应（含 401）都说明可达
    } catch {
      return false;
    }
  }

  private async fetchToken(body: URLSearchParams): Promise<TokenState | null> {
    const response = await this.webVpn.fetch(endpoints.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof data.access_token !== "string") {
      if (body.get("grant_type") === "password") {
        throw new Error(
          `CC98 登录失败: ${String(data.error_description ?? data.error ?? response.status)}`
        );
      }
      return null;
    }
    return {
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
      expiresAt: Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000 - 60_000
    };
  }

  private async ensureToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) {
      return this.token.accessToken;
    }

    // 优先用 refresh token
    if (this.token?.refreshToken) {
      const refreshed = await this.fetchToken(
        new URLSearchParams({
          refresh_token: this.token.refreshToken,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          grant_type: "refresh_token",
          scope: "cc98-api openid offline_access"
        })
      );
      if (refreshed) {
        this.token = refreshed;
        return refreshed.accessToken;
      }
    }

    const token = await this.fetchToken(
      new URLSearchParams({
        username: this.config.username,
        password: this.config.password,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: "password",
        scope: "cc98-api openid offline_access"
      })
    );
    this.token = token;
    return token!.accessToken;
  }

  /** 发起已认证的 GET 请求，返回解析后的 JSON */
  async get<T = unknown>(url: string): Promise<T> {
    await this.ensureInit();
    let accessToken = await this.ensureToken();

    let response = await this.webVpn.fetch(url, {
      headers: { authorization: `Bearer ${accessToken}` }
    });

    if (response.status === 401) {
      this.token = null;
      accessToken = await this.ensureToken();
      response = await this.webVpn.fetch(url, {
        headers: { authorization: `Bearer ${accessToken}` }
      });
    }

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`CC98 API ${response.status} ${response.statusText}: ${text.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  /** 下载二进制资源（如帖子图片），走与 API 相同的直连/WebVPN 通道 */
  async getBinary(url: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string }> {
    await this.ensureInit();
    const response = await this.webVpn.fetch(url, {
      headers: { referer: "https://www.cc98.org/" }
    });
    if (!response.ok) {
      throw new Error(`下载失败 ${response.status} ${response.statusText}: ${url}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`图片过大（${(buffer.byteLength / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(0)}MB 上限）: ${url}`);
    }
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
    return { data: buffer, mimeType };
  }

  getNetworkStatus(): { webVpnEnabled: boolean; webVpnLoggedIn: boolean } {
    const s = this.webVpn.getStatus();
    return { webVpnEnabled: s.enabled, webVpnLoggedIn: s.loggedIn };
  }
}
