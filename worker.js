// 888travel (RoamRadar) sync worker (Cloudflare)
// One hub. Your app is the only UI. Everything else is headless:
//   - Google Calendar    reads events you already drop in (Booking, Airbnb...) as trip segments, writes one clean event per trip
//   - Gmail + Claude      parses confirmation emails (drivers, transfers) into segments
//   - TripIt API          OPTIONAL drop-in replacement for ingestion (see note in ingestSegments)
//
// Storage: one KV namespace bound as TRIPS, single JSON doc under key "store".
// Secrets (wrangler secret put NAME) - all optional, everything connects in-app too:
//   ANTHROPIC_API_KEY
//   GOOGLE_CLIENT_ID  GOOGLE_CLIENT_SECRET  GOOGLE_REFRESH_TOKEN  GOOGLE_CALENDAR_ID(optional, default "primary")
//   CALENDLY_TOKEN (optional)

const API_VERSION = "2026.12.30.6";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));

    // Serve SPA shell for direct deep-link routes (/app/trip/:id, /app/calendar, etc.)
    if ((url.pathname === "/app" || url.pathname.startsWith("/app/")) && (request.method === "GET" || request.method === "HEAD") && env.ASSETS) {
      return env.ASSETS.fetch(new Request(new URL("/app", url.origin), request));
    }
    // Serve root & static public assets (/sw.js, manifest, favicons, icons) when routed through Worker
    const staticAssetExact = new Set([
      "/", "/index.html", "/sw.js", "/manifest.webmanifest",
      "/favicon.ico", "/favicon.svg", "/favicon-16x16.png", "/favicon-32x32.png",
      "/icon-180.png", "/icon-192.png", "/icon-512.png", "/og-888travel.png", "/robots.txt", "/sitemap.xml"
    ]);
    if (env.ASSETS && (request.method === "GET" || request.method === "HEAD") && (staticAssetExact.has(url.pathname) || url.pathname.startsWith("/screenshots/"))) {
      return env.ASSETS.fetch(request);
    }

    // --- Auto-migrate legacy single-user data on first run
    await ensureMultiTenantMigration(env);

    // --- Authentication status & configuration
    if (url.pathname === "/auth/status" && request.method === "GET") {
      const authSet = !!(await env.TRIPS.get("auth"));
      const authEmail = (await env.TRIPS.get("auth_email")) || null;
      const resendKey = await getResendKey(env);
      const places = await getGooglePlacesConfig(env);
      const sysConfig = await getSystemConfig(env);
      const session = await resolveSession(request, env);
      return cors(json({
        set: authSet,
        email: authEmail ? maskEmail(authEmail) : null,
        fullEmail: authEmail,
        resendConfigured: !!resendKey,
        googlePlacesConfigured: places.configured,
        allowRegistration: sysConfig.allow_registration,
        authenticated: !!session,
        currentUser: session ? { uid: session.uid, email: session.email, role: session.role } : null
      }));
    }

    // --- Multi-Tenant Login (Email + Password)
    if (url.pathname === "/auth/login" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const pw = (body && body.password) || "";
      const email = ((body && body.email) || "").trim().toLowerCase();
      if (!pw || !email) return cors(json({ error: "email and password required" }, 400));
      const hash = await sha256(pw);
      const storedHash = await env.TRIPS.get("auth");

      // First-time setup on fresh instance
      if (!storedHash) {
        await env.TRIPS.put("auth", hash);
        await env.TRIPS.put("auth_email", email);
        const adminUser = {
          uid: "usr_admin",
          email,
          passwordHash: hash,
          role: "admin",
          status: "active",
          createdAt: Date.now()
        };
        await saveUser(env, adminUser);
        await saveSystemConfig(env, {
          allow_registration: false,
          admin_email: email,
          shared_ai_pool: false,
          version: 2
        });
        const token = await createSession(env, adminUser, { authMethod: "password" });
        ctx.waitUntil(pingInstallCount(env));
        return okLogin(token, adminUser);
      }

      // Check registered users table
      let user = await getUserByEmail(env, email);
      if (!user) {
        // Fallback check legacy admin
        const storedEmail = ((await env.TRIPS.get("auth_email")) || "").trim().toLowerCase();
        if (storedHash === hash && (!storedEmail || storedEmail === email)) {
          user = {
            uid: "usr_admin",
            email,
            passwordHash: hash,
            role: "admin",
            status: "active",
            createdAt: Date.now()
          };
          await saveUser(env, user);
        }
      }

      if (!user) return cors(json({ error: "wrong email or password" }, 401));
      if (user.passwordHash !== hash) return cors(json({ error: "wrong email or password" }, 401));
      if (user.status === "disabled") return cors(json({ error: "account is suspended" }, 403));

      const token = await createSession(env, user, { authMethod: "password" });
      return okLogin(token, user);
    }

    // --- Multi-Tenant Registration Gateway
    if (url.pathname === "/auth/register" && request.method === "POST") {
      const cfg = await getSystemConfig(env);
      if (!cfg.allow_registration) {
        return cors(json({ error: "註冊功能目前已關閉，僅限管理員或既有用戶登入 / Registration is currently closed" }, 403));
      }

      const body = await request.json().catch(() => ({}));
      const email = ((body && body.email) || "").trim().toLowerCase();
      const pw = (body && body.password) || "";
      const turnstileToken = (body && body.turnstileToken) || "";

      if (!email || !email.includes("@")) {
        return cors(json({ error: "請輸入有效的電子信箱 / Valid email required" }, 400));
      }
      if (!pw || pw.length < 6) {
        return cors(json({ error: "密碼長度至少需 6 個字元 / Password must be at least 6 characters" }, 400));
      }

      if (env.TURNSTILE_SECRET_KEY) {
        const clientIp = request.headers.get("CF-Connecting-IP") || "";
        const verified = await verifyTurnstile(env, turnstileToken, clientIp);
        if (!verified) {
          return cors(json({ error: "人機驗證失敗，請重試 / Bot verification failed" }, 403));
        }
      }

      const existingUser = await getUserByEmail(env, email);
      if (existingUser) {
        return cors(json({ error: "此信箱已註冊，請直接登入 / Account already exists, please sign in" }, 409));
      }

      const uid = "usr_" + randHex(8);
      const hash = await sha256(pw);
      const newUser = {
        uid,
        email,
        passwordHash: hash,
        role: "user",
        status: "active",
        createdAt: Date.now()
      };
      await saveUser(env, newUser);
      await saveTenantStore(env, uid, { trips: {}, seenEmails: {}, deletedSegs: {} });

      const token = await createSession(env, newUser, { authMethod: "password" });
      return okLogin(token, newUser, 201);
    }

    // --- OTP Verification Code Dispatch (Login & Registration)
    if (url.pathname === "/auth/otp/send" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const email = ((body && body.email) || "").trim().toLowerCase();
      const purpose = (body && body.purpose) || "login";
      if (!email || !email.includes("@")) return cors(json({ error: "請輸入有效的電子信箱 / Valid email required" }, 400));

      const cfg = await getSystemConfig(env);
      const existingUser = await getUserByEmail(env, email);
      const storedAuth = await env.TRIPS.get("auth");
      const storedEmail = ((await env.TRIPS.get("auth_email")) || "").trim().toLowerCase();
      const isAdmin = storedAuth && storedEmail && storedEmail === email;

      if (purpose === "register") {
        if (!cfg.allow_registration) {
          return cors(json({ error: "註冊功能目前已關閉 / Registration is currently closed" }, 403));
        }
        if (existingUser || isAdmin) {
          return cors(json({ error: "此信箱已註冊，請直接登入 / Account already exists" }, 409));
        }
      } else {
        if (!existingUser && !isAdmin && storedAuth) {
          return cors(json({ error: "此信箱尚未註冊，請先註冊帳號 / Account not recognized" }, 403));
        }
      }

      const resendKey = await getResendKey(env);
      if (!resendKey) {
        return cors(json({ error: "尚未設定 Resend API 金鑰，請先使用密碼登入並於設定頁面配置 Resend / Resend API key not configured" }, 400));
      }

      // Rate Limit 1: 60-second cooldown
      const cooldown = await env.TRIPS.get("otp_cd:" + email);
      if (cooldown) {
        return cors(json({ error: "請求過於頻繁，請等待 60 秒後再重新發送 / Please wait 60s before requesting another code" }, 429));
      }

      // Rate Limit 2: Hourly quota (5 per email per hour)
      const hourlyKey = "otp_rate:" + email;
      const hourlyRaw = await env.TRIPS.get(hourlyKey);
      const hourlyCount = hourlyRaw ? parseInt(hourlyRaw, 10) : 0;
      if (hourlyCount >= 5) {
        return cors(json({ error: "驗證碼發送次數已達每小時上限 (5次)，請稍後再試 / Hourly limit exceeded" }, 429));
      }
      await env.TRIPS.put(hourlyKey, String(hourlyCount + 1), { expirationTtl: 3600 });

      // Generate 6-digit numeric OTP code
      const code = Math.floor(100000 + Math.random() * 900000).toString();
      await env.TRIPS.put("otp:" + email, JSON.stringify({ code, attempts: 0, createdAt: Date.now(), purpose }), { expirationTtl: 600 });
      await env.TRIPS.put("otp_cd:" + email, "1", { expirationTtl: 60 });

      try {
        await sendEmailViaResend(env, {
          to: email,
          subject: `【888漫步旅遊 / 888travel】您的驗證碼：${code}`,
          text: `您好！\n\n您的 888漫步旅遊 (888travel) 驗證碼為：\n\n${code}\n\n驗證碼有效期為 10 分鐘。如果您並未要求此驗證碼，請忽略此郵件。`,
          html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang TC','Noto Sans TC',sans-serif;max-width:480px;margin:0 auto;background:#ECE7DC;padding:36px 24px;border-radius:18px;">
            <div style="background:#FFFFFF;border-radius:14px;padding:32px 28px;box-shadow:0 12px 36px rgba(22,19,12,0.08);text-align:center;">
              <div style="font-size:20px;font-weight:800;color:#16130C;margin-bottom:8px;">888漫步旅遊 · 888travel</div>
              <div style="font-size:14px;color:#756D5E;margin-bottom:24px;">一次性登入與驗證安全碼 (One-Time Password)</div>
              <div style="background:#F6F2E9;border:1px solid rgba(22,19,12,0.1);border-radius:10px;padding:18px;margin:18px 0;">
                <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,monospace;font-size:36px;font-weight:800;letter-spacing:8px;color:#FF5A35;line-height:1;">${code}</div>
              </div>
              <div style="font-size:13px;color:#756D5E;line-height:1.6;margin-top:16px;">
                此驗證碼於 <b>10 分鐘內有效</b>。<br>
                若您並未主動索取此驗證碼，請忽略此郵件。
              </div>
            </div>
          </div>`
        });
        return cors(json({ ok: true, message: "驗證碼已寄出至您的信箱，10 分鐘內有效。" }));
      } catch (err) {
        return cors(json({ error: "寄送驗證碼失敗：" + (err && err.message ? err.message : String(err)) }, 500));
      }
    }

    // --- OTP Verify & Session Minting
    if (url.pathname === "/auth/otp/verify" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const email = ((body && body.email) || "").trim().toLowerCase();
      const code = ((body && body.code) || "").trim();
      const setPassword = (body && body.password) || "";
      if (!email || !code) return cors(json({ error: "信箱與驗證碼皆為必填 / Email and code required" }, 400));

      const otpRaw = await env.TRIPS.get("otp:" + email);
      if (!otpRaw) return cors(json({ error: "驗證碼不存在或已過期，請重新索取 / Invalid or expired code" }, 400));

      let otpData;
      try { otpData = JSON.parse(otpRaw); } catch(e) { otpData = null; }
      if (!otpData || !otpData.code) return cors(json({ error: "驗證碼格式異常，請重新索取 / Invalid code state" }, 400));

      if ((otpData.attempts || 0) >= 5) {
        await env.TRIPS.delete("otp:" + email);
        return cors(json({ error: "驗證碼嘗試錯誤次數過多，已失效，請重新索取 / Too many attempts" }, 400));
      }

      if (otpData.code !== code) {
        otpData.attempts = (otpData.attempts || 0) + 1;
        await env.TRIPS.put("otp:" + email, JSON.stringify(otpData), { expirationTtl: 600 });
        return cors(json({ error: "驗證碼不正確，請重新檢查 / Incorrect verification code" }, 401));
      }

      // Verification succeeded: remove OTP
      await env.TRIPS.delete("otp:" + email);

      let storedHash = await env.TRIPS.get("auth");
      const storedEmail = ((await env.TRIPS.get("auth_email")) || "").trim().toLowerCase();

      // First-time setup via OTP on fresh instance
      if (!storedHash) {
        storedHash = setPassword ? await sha256(setPassword) : await sha256(crypto.randomUUID() + "-" + Date.now());
        await env.TRIPS.put("auth", storedHash);
        await env.TRIPS.put("auth_email", email);
        const adminUser = {
          uid: "usr_admin",
          email,
          passwordHash: storedHash,
          role: "admin",
          status: "active",
          createdAt: Date.now()
        };
        await saveUser(env, adminUser);
        await saveSystemConfig(env, {
          allow_registration: false,
          admin_email: email,
          shared_ai_pool: false,
          version: 2
        });
        const token = await createSession(env, adminUser, { authMethod: "otp" });
        ctx.waitUntil(pingInstallCount(env));
        return okLogin(token, adminUser);
      }

      let user = await getUserByEmail(env, email);
      if (!user) {
        if (storedEmail && storedEmail === email) {
          user = {
            uid: "usr_admin",
            email,
            passwordHash: storedHash,
            role: "admin",
            status: "active",
            createdAt: Date.now()
          };
          await saveUser(env, user);
        } else if (otpData.purpose === "register") {
          const cfg = await getSystemConfig(env);
          if (!cfg.allow_registration) {
            return cors(json({ error: "註冊功能目前已關閉 / Registration closed" }, 403));
          }
          const hash = setPassword ? await sha256(setPassword) : "";
          const uid = "usr_" + randHex(8);
          user = {
            uid,
            email,
            passwordHash: hash,
            role: "user",
            status: "active",
            createdAt: Date.now()
          };
          await saveUser(env, user);
          await saveTenantStore(env, uid, { trips: {}, seenEmails: {}, deletedSegs: {} });
        } else {
          return cors(json({ error: "用戶不存在，請先註冊帳號 / Account not found" }, 404));
        }
      }

      const token = await createSession(env, user, { authMethod: "otp" });
      return okLogin(token, user);
    }

    // --- Log out: revoke session & expire cookie
    if (url.pathname === "/auth/logout" && request.method === "POST") {
      const header = request.headers.get("X-Auth") || "";
      const m = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)tk=([^;]+)/);
      const token = header || (m ? m[1] : "");
      if (token && token.startsWith("s_")) {
        await env.TRIPS.delete("session:" + token);
      }
      const r = cors(json({ ok: true }));
      r.headers.append("Set-Cookie", `tk=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`);
      return r;
    }

    // --- WebAuthn / Passkey Authentication & Management
    if (url.pathname === "/auth/passkeys/login/options" && request.method === "GET") {
      const rpId = getPasskeyRpId(url, env);
      const challenge = toB64Url(crypto.getRandomValues(new Uint8Array(32)));
      const challengeId = randHex(16);
      await env.TRIPS.put("pk_chal:" + challengeId, JSON.stringify({
        challenge,
        rpId,
        purpose: "login",
        userVerification: "required",
        createdAt: Date.now()
      }), { expirationTtl: 300 });
      return noStore(cors(json({
        ok: true,
        challengeId,
        options: {
          challenge,
          rpId,
          timeout: 60000,
          allowCredentials: [],
          userVerification: "required"
        }
      })));
    }

    if (url.pathname === "/auth/passkeys/login/verify" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const challengeId = String(body.challengeId || "").trim();
      const credential = body.credential;
      if (!challengeId || !credential || !credential.id || !credential.response) {
        return noStore(cors(json({ error: "Invalid passkey assertion payload" }, 400)));
      }
      if (isChallengeMarkedUsed(challengeId)) {
        return noStore(cors(json({ error: "Passkey challenge already used" }, 400)));
      }

      const [chalRaw, chalUsed] = await Promise.all([
        env.TRIPS.get("pk_chal:" + challengeId),
        env.TRIPS.get("pk_chal_used:" + challengeId)
      ]);
      if (!chalRaw || chalUsed) {
        return noStore(cors(json({ error: "Passkey challenge expired, please try again / 驗證挑戰已過期，請重試" }, 400)));
      }
      let chalData;
      try { chalData = JSON.parse(chalRaw); } catch (e) { chalData = null; }
      if (!chalData || chalData.purpose !== "login") {
        return noStore(cors(json({ error: "Invalid passkey challenge state" }, 400)));
      }
      if (!markChallengeUsed(challengeId)) {
        return noStore(cors(json({ error: "Passkey challenge already used" }, 400)));
      }
      await Promise.all([
        env.TRIPS.put("pk_chal_used:" + challengeId, "1", { expirationTtl: 360 }),
        env.TRIPS.delete("pk_chal:" + challengeId)
      ]);

      const credId = String(credential.id).trim();
      if (!isValidB64Url(credId)) {
        return noStore(cors(json({ error: "Malformed credential ID" }, 400)));
      }
      const [revBefore, credRaw] = await Promise.all([
        env.TRIPS.get("passkey_revoked_before:" + credId),
        env.TRIPS.get("passkey:" + credId)
      ]);
      if (!credRaw) {
        return noStore(cors(json({ error: "Passkey not found on server / 伺服器查無此 Passkey，可能已被移除" }, 404)));
      }
      let storedCred;
      try { storedCred = JSON.parse(credRaw); } catch (e) { storedCred = null; }
      if (!storedCred || !storedCred.uid || !storedCred.credentialPublicKey) {
        return noStore(cors(json({ error: "Corrupted passkey record" }, 404)));
      }
      if (revBefore && (storedCred.registeredAt || 0) <= Number(revBefore)) {
        return noStore(cors(json({ error: "Passkey not found on server / 伺服器查無此 Passkey，可能已被移除" }, 404)));
      }
      const [pkLink, userIds] = await Promise.all([
        env.TRIPS.get("user_pk:" + storedCred.uid + ":" + credId),
        getUserPasskeyIds(env, storedCred.uid)
      ]);
      if (!pkLink && !userIds.includes(credId)) {
        return noStore(cors(json({ error: "Passkey registration incomplete or syncing, please retry / Passkey 尚未完成綁定或正在同步，請重試" }, 503)));
      }

      let usage = null;
      try {
        usage = await getPasskeyUsage(env, credId);
      } catch (e) {
        return noStore(cors(json({ error: "Temporary storage error verifying passkey, please retry" }, 503)));
      }
      const effectiveCounter = usage && typeof usage.counter === "number" ? usage.counter : (storedCred.counter || 0);

      const verification = await verifyPasskeyAssertion({
        credential,
        storedCred: { ...storedCred, counter: effectiveCounter },
        expectedChallenge: chalData.challenge,
        expectedOrigin: getPasskeyOrigin(url, env),
        expectedRpId: chalData.rpId,
        requireUserVerification: chalData.userVerification === "required"
      });
      if (!verification.ok) {
        return noStore(cors(json({ error: verification.error || "Passkey verification failed" }, 401)));
      }

      const user = await getUserById(env, storedCred.uid);
      if (!user) {
        return noStore(cors(json({ error: "Associated user account not found" }, 404)));
      }
      if (user.status === "disabled") {
        return noStore(cors(json({ error: "account is suspended" }, 403)));
      }

      const revBeforeMid = await env.TRIPS.get("passkey_revoked_before:" + credId);
      if (revBeforeMid && (storedCred.registeredAt || 0) <= Number(revBeforeMid)) {
        return noStore(cors(json({ error: "Passkey has been revoked" }, 404)));
      }

      const nextUsage = {
        counter: verification.newCounter,
        lastUsedAt: Date.now()
      };
      if (verification.newCounter > effectiveCounter) {
        try {
          await savePasskeyUsage(env, credId, nextUsage);
        } catch (e) {
          return noStore(cors(json({ error: "Temporary storage error updating passkey usage, please retry" }, 503)));
        }
      } else {
        const bgUsage = savePasskeyUsage(env, credId, nextUsage).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(bgUsage);
      }

      const token = await createSession(env, user, {
        authMethod: "passkey",
        passkeyId: credId,
        passkeyRegisteredAt: storedCred.registeredAt || 0
      });
      const revBeforePost = await env.TRIPS.get("passkey_revoked_before:" + credId);
      if (revBeforePost && (storedCred.registeredAt || 0) <= Number(revBeforePost)) {
        await env.TRIPS.delete("session:" + token);
        return noStore(cors(json({ error: "Passkey has been revoked" }, 404)));
      }
      return noStore(okLogin(token, user));
    }

    if (url.pathname.startsWith("/auth/passkeys")) {
      const blocked = await authGuard(request, env);
      if (blocked) return noStore(cors(blocked));
      const session = request.session;
      const user = await ensurePasskeyUserId(env, await getUserById(env, session.uid));
      if (!user) return noStore(cors(json({ error: "User record not found" }, 404)));
      const rpId = getPasskeyRpId(url, env);

      if (url.pathname === "/auth/passkeys/register/options" && request.method === "GET") {
        const promotion = url.searchParams.get("promotion") === "1";
        const { creds: existingCreds } = await listUserPasskeys(env, user.uid);
        const challenge = toB64Url(crypto.getRandomValues(new Uint8Array(32)));
        const challengeId = randHex(16);
        await env.TRIPS.put("pk_chal:" + challengeId, JSON.stringify({
          challenge,
          rpId,
          uid: user.uid,
          purpose: "register",
          userVerification: "required",
          createdAt: Date.now()
        }), { expirationTtl: 300 });

        const authenticatorSelection = {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required"
        };
        if (promotion) authenticatorSelection.authenticatorAttachment = "platform";

        return noStore(cors(json({
          ok: true,
          challengeId,
          options: {
            challenge,
            rp: { id: rpId, name: "888travel" },
            user: {
              id: user.passkeyUserId,
              name: user.email,
              displayName: user.displayName || user.email
            },
            pubKeyCredParams: [
              { type: "public-key", alg: -8 },
              { type: "public-key", alg: -7 },
              { type: "public-key", alg: -257 }
            ],
            excludeCredentials: existingCreds.map((c) => ({
              type: "public-key",
              id: c.id,
              ...(Array.isArray(c.transports) && c.transports.length ? { transports: c.transports } : {})
            })),
            authenticatorSelection,
            attestation: "none",
            timeout: 60000
          }
        })));
      }

      if (url.pathname === "/auth/passkeys/register/verify" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const challengeId = String(body.challengeId || "").trim();
        const credential = body.credential;
        const customName = body.name ? String(body.name).trim() : "";
        if (!challengeId || !credential || !credential.id || !credential.response) {
          return noStore(cors(json({ error: "Invalid passkey registration payload" }, 400)));
        }
        if (inFlightRegisterChallenges.has(challengeId)) {
          return noStore(cors(json({ error: "Registration verification already in progress" }, 409)));
        }
        inFlightRegisterChallenges.add(challengeId);
        try {
          const [chalRaw, chalUsed, revBeforePrev, ownerPrev] = await Promise.all([
            env.TRIPS.get("pk_chal:" + challengeId),
            env.TRIPS.get("pk_chal_used:" + challengeId),
            env.TRIPS.get("passkey_revoked_before:" + String(credential.id || "").trim()),
            env.TRIPS.get("passkey_owner:" + String(credential.id || "").trim())
          ]);
          if (chalUsed) {
            try {
              const usedMeta = JSON.parse(chalUsed);
              const reqCredId = String(credential.id || "").trim();
              if (usedMeta && usedMeta.ok && usedMeta.uid === user.uid && usedMeta.credId && usedMeta.credId === reqCredId) {
                const [existingRaw, existingLink] = await Promise.all([
                  env.TRIPS.get("passkey:" + reqCredId),
                  env.TRIPS.get("user_pk:" + user.uid + ":" + reqCredId)
                ]);
                if (existingRaw && existingLink) {
                  const existingCred = JSON.parse(existingRaw);
                  const isRevokedCred = Boolean(revBeforePrev && (existingCred.registeredAt || 0) <= Number(revBeforePrev));
                  if (existingCred && existingCred.uid === user.uid && !isRevokedCred) {
                    return noStore(cors(json({
                      ok: true,
                      idempotentRetry: true,
                      rpId,
                      userId: user.passkeyUserId,
                      credential: toPublicPasskeySummary(existingCred)
                    }, 200)));
                  }
                }
              }
            } catch (e) {}
            return noStore(cors(json({ error: "Registration challenge already used" }, 400)));
          }
          if (isChallengeMarkedUsed(challengeId) || !chalRaw) {
            return noStore(cors(json({ error: "Registration challenge expired, please retry" }, 400)));
          }
          let chalData;
          try { chalData = JSON.parse(chalRaw); } catch (e) { chalData = null; }
          if (!chalData || chalData.purpose !== "register" || chalData.uid !== user.uid) {
            await consumePasskeyChallenge(env, challengeId);
            return noStore(cors(json({ error: "Registration challenge mismatch" }, 400)));
          }

          const reg = await verifyPasskeyRegistration({
            credential,
            expectedChallenge: chalData.challenge,
            expectedOrigin: getPasskeyOrigin(url, env),
            expectedRpId: chalData.rpId,
            requireUserVerification: chalData.userVerification === "required",
            allowedAlgs: [-8, -7, -257]
          });
          if (!reg.ok) {
            await consumePasskeyChallenge(env, challengeId);
            return noStore(cors(json({ error: reg.error || "Failed to verify passkey registration" }, 400)));
          }

          const ids = await getUserPasskeyIds(env, user.uid);
          const [existingGlobal, revBeforeReg, ownerReg] = await Promise.all([
            env.TRIPS.get("passkey:" + reg.credId),
            env.TRIPS.get("passkey_revoked_before:" + reg.credId),
            env.TRIPS.get("passkey_owner:" + reg.credId)
          ]);
          const effectiveOwner = ownerReg || ownerPrev;
          const effectiveRevBefore = revBeforeReg || revBeforePrev;
          if (effectiveOwner && effectiveOwner !== user.uid) {
            await consumePasskeyChallenge(env, challengeId);
            return noStore(cors(json({ error: "Credential already bound to another account" }, 409)));
          }
          if (existingGlobal) {
            let prev;
            try { prev = JSON.parse(existingGlobal); } catch (e) {}
            if (prev && prev.uid && prev.uid !== user.uid) {
              await consumePasskeyChallenge(env, challengeId);
              return noStore(cors(json({ error: "Credential already bound to another account" }, 409)));
            }
            const prevValid = prev && prev.uid && prev.credentialPublicKey && (!effectiveRevBefore || (prev.registeredAt || 0) > Number(effectiveRevBefore));
            if (prevValid && prev.uid === user.uid && ids.includes(reg.credId)) {
              await consumePasskeyChallenge(env, challengeId);
              return noStore(cors(json({ error: "This passkey is already registered" }, 409)));
            }
          }

          const uaLabel = inferDevicePasskeyName(request.headers.get("User-Agent") || "");
          const providerInfo = resolveAaguidProvider(reg.aaguid, uaLabel);
          const now = Math.max(Date.now(), (Number(effectiveRevBefore) || 0) + 1);
          const storedCred = {
            id: reg.credId,
            uid: user.uid,
            passkeyUserId: user.passkeyUserId,
            credentialPublicKey: reg.cosePublicKeyB64Url,
            alg: reg.alg,
            credentialType: "public-key",
            credentialDeviceType: reg.credentialDeviceType,
            credentialBackedUp: reg.credentialBackedUp,
            aaguid: reg.aaguid,
            name: customName || providerInfo.name,
            providerIcon: providerInfo.icon || "",
            transports: Array.isArray(credential.response.transports) ? credential.response.transports.map(String) : [],
            counter: reg.counter,
            registeredAt: now,
            lastUsedAt: null,
            sessionTagged: true
          };
          // Write user_pk index, durable owner lock, and metadata BEFORE passkey:<id>.
          await Promise.all([
            savePasskeyUsage(env, reg.credId, { counter: reg.counter, lastUsedAt: null }),
            savePasskeyName(env, reg.credId, storedCred.name),
            env.TRIPS.put("passkey_owner:" + reg.credId, user.uid),
            env.TRIPS.put("user_pk:" + user.uid + ":" + reg.credId, "1")
          ]);
          await env.TRIPS.put("passkey:" + reg.credId, JSON.stringify(storedCred));
          await consumePasskeyChallenge(env, challengeId, { ok: true, uid: user.uid, credId: reg.credId });
          return noStore(cors(json({
            ok: true,
            rpId,
            userId: user.passkeyUserId,
            credential: toPublicPasskeySummary(storedCred)
          }, 201)));
        } finally {
          inFlightRegisterChallenges.delete(challengeId);
        }
      }

      if (url.pathname === "/auth/passkeys" && request.method === "GET") {
        const { creds, complete } = await listUserPasskeys(env, user.uid);
        return noStore(cors(json({
          ok: true,
          rpId,
          userId: user.passkeyUserId,
          name: user.email,
          displayName: user.displayName || user.email,
          complete,
          credentials: creds.map(toPublicPasskeySummary)
        })));
      }

      if (url.pathname === "/auth/passkeys/profile" && request.method === "PUT") {
        const body = await request.json().catch(() => ({}));
        const displayName = String(body.displayName || "").trim();
        if (!displayName) return noStore(cors(json({ error: "Display name cannot be empty" }, 400)));
        user.displayName = displayName.slice(0, 80);
        await saveUser(env, user);
        return noStore(cors(json({
          ok: true,
          rpId,
          userId: user.passkeyUserId,
          name: user.email,
          displayName: user.displayName
        })));
      }

      const pkItemMatch = url.pathname.match(/^\/auth\/passkeys\/([A-Za-z0-9_-]+)\/?$/);
      if (pkItemMatch && request.method === "PUT") {
        const credId = pkItemMatch[1];
        const [raw, revBefore] = await Promise.all([
          env.TRIPS.get("passkey:" + credId),
          env.TRIPS.get("passkey_revoked_before:" + credId)
        ]);
        if (!raw) return noStore(cors(json({ error: "Credential not found." }, 404)));
        const cred = JSON.parse(raw);
        if (cred.uid !== user.uid || (revBefore && (cred.registeredAt || 0) <= Number(revBefore))) {
          return noStore(cors(json({ error: "Credential not found." }, 404)));
        }
        const body = await request.json().catch(() => ({}));
        const newName = String(body.name || "").trim();
        if (!newName) return noStore(cors(json({ error: "Name cannot be empty" }, 400)));
        const cleanName = newName.slice(0, 80);
        await savePasskeyName(env, credId, cleanName);
        const usage = await getPasskeyUsage(env, credId);
        return noStore(cors(json({ ok: true, credential: toPublicPasskeySummary({ ...cred, ...(usage || {}), name: cleanName }) })));
      }

      if (pkItemMatch && request.method === "DELETE") {
        const credId = pkItemMatch[1];
        const [raw, revBefore, pkLink, legacyIds] = await Promise.all([
          env.TRIPS.get("passkey:" + credId),
          env.TRIPS.get("passkey_revoked_before:" + credId),
          env.TRIPS.get("user_pk:" + user.uid + ":" + credId),
          getLegacyUserPasskeyIds(env, user.uid)
        ]);
        let cred = null;
        if (raw) { try { cred = JSON.parse(raw); } catch (e) { cred = null; } }
        if (raw && (!cred || cred.uid !== user.uid)) {
          return noStore(cors(json({ error: "Credential not found." }, 404)));
        }
        if (!raw && !pkLink && !legacyIds.includes(credId)) {
          return noStore(cors(json({ error: "Credential not found." }, 404)));
        }
        const callerHeader = request.headers.get("X-Auth") || "";
        const callerCookie = ((request.headers.get("Cookie") || "").match(/(?:^|;\s*)tk=([^;]+)/) || [])[1] || "";
        const callerToken = callerHeader || callerCookie;
        // Only preserve callers that explicitly authenticated with a non-passkey session;
        // untagged pre-upgrade sessions must never be promoted or exempted from revocation.
        const preserveCaller = (session.authMethod === "password" || session.authMethod === "otp") ? callerToken : "";
        const revTs = String(Math.max(Number(revBefore) || 0, Date.now(), (cred && cred.registeredAt) || 0));
        // 1. Write durable watermark, owner lock, and legacy cutoff FIRST, then complete all
        // credential/index deletions in O(1) KV ops so large session namespaces never block cleanup.
        const writes = [
          env.TRIPS.put("passkey_revoked_before:" + credId, revTs),
          env.TRIPS.put("passkey_owner:" + credId, user.uid)
        ];
        // Only pre-upgrade passkeys (without sessionTagged) can have issued untagged sessions;
        // post-upgrade passkeys always tag sessions with passkeyId so password/OTP sessions stay safe.
        if (!cred || !cred.sessionTagged) {
          const prevCutRaw = await env.TRIPS.get("user_legacy_cutoff:" + user.uid);
          let prevMin = Infinity, prevMax = 0;
          if (prevCutRaw) {
            try {
              const p = JSON.parse(prevCutRaw);
              if (p && typeof p === "object") {
                if (typeof p.min === "number") prevMin = p.min;
                if (typeof p.max === "number") prevMax = p.max;
              }
            } catch (e) { prevMax = Number(prevCutRaw) || 0; prevMin = 0; }
          }
          const curMin = (cred && cred.registeredAt) || 0;
          const nextMin = Math.min(prevMin, curMin);
          const nextMax = Math.max(prevMax, Number(revTs));
          writes.push(env.TRIPS.put("user_legacy_cutoff:" + user.uid, JSON.stringify({
            min: Number.isFinite(nextMin) ? nextMin : curMin,
            max: nextMax
          })));
        }
        await Promise.all(writes);
        await Promise.all([
          env.TRIPS.delete("passkey:" + credId),
          env.TRIPS.delete("passkey_usage:" + credId),
          env.TRIPS.delete("passkey_name:" + credId),
          env.TRIPS.delete("user_pk:" + user.uid + ":" + credId)
        ]);
        if (legacyIds.includes(credId)) {
          const nextLegacy = legacyIds.filter((x) => x !== credId);
          await env.TRIPS.put("user_passkeys:" + user.uid, JSON.stringify(nextLegacy));
        }
        // Best-effort bounded session key cleanup in background; resolveSessionToken already
        // enforces passkey_revoked_before and legacyCutoff deterministically on every request.
        const legacyRange = (!cred || !cred.sessionTagged)
          ? { min: (cred && cred.registeredAt) || 0, max: Number(revTs) }
          : null;
        const sweepPromise = revokeActivePasskeySessions(env, user.uid, credId, Number(revTs), preserveCaller, 25, legacyRange).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sweepPromise);
        else await sweepPromise;
        const remainingIds = (await getUserPasskeyIds(env, user.uid)).filter((x) => x !== credId);
        return noStore(cors(json({
          ok: true,
          rpId,
          userId: user.passkeyUserId,
          remainingIds
        })));
      }

      return noStore(cors(json({ error: "Not found" }, 404)));
    }

    // --- Admin: System Configuration (Registration Toggle & Shared AI Pool)
    if (url.pathname === "/admin/config" && request.method === "POST") {
      const session = await resolveSession(request, env);
      if (!session || session.role !== "admin") {
        return cors(json({ error: "需要管理員權限 / Admin privilege required" }, 403));
      }
      const body = await request.json().catch(() => ({}));
      const cfg = await getSystemConfig(env);
      if (typeof body.allow_registration === "boolean") {
        cfg.allow_registration = body.allow_registration;
      }
      if (typeof body.shared_ai_pool === "boolean") {
        cfg.shared_ai_pool = body.shared_ai_pool;
      }
      await saveSystemConfig(env, cfg);
      return cors(json({ ok: true, config: cfg }));
    }
    if (url.pathname === "/admin/config" && request.method === "GET") {
      const session = await resolveSession(request, env);
      if (!session || session.role !== "admin") {
        return cors(json({ error: "需要管理員權限 / Admin privilege required" }, 403));
      }
      const cfg = await getSystemConfig(env);
      return cors(json({ ok: true, config: cfg }));
    }

    // --- Admin: List Registered Users
    if (url.pathname === "/admin/users" && request.method === "GET") {
      const session = await resolveSession(request, env);
      if (!session || session.role !== "admin") {
        return cors(json({ error: "需要管理員權限 / Admin privilege required" }, 403));
      }
      const userList = await listAllUsers(env);
      return cors(json({ ok: true, users: userList }));
    }
    // --- Google consent flow. These two are plain browser NAVIGATIONS, not app
    // fetches, so they cannot carry the X-Auth header and may lack the session
    // cookie (e.g. a login from before cookies existed, or a PWA's separate
    // cookie jar). /google/connect therefore accepts the session token as ?t=
    // (the app puts it there), and /google/callback is authorised by its
    // single-use state code instead - Google's redirect carries no credentials.
    if (url.pathname === "/google/connect" && request.method === "GET") {
      const stored = await env.TRIPS.get("auth");
      const t = url.searchParams.get("t") || "";
      const cm = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)tk=([^;]+)/);
      const token = t || (cm ? cm[1] : "");

      const session = (await resolveSession(request, env)) || (t ? await resolveSessionToken(t, env) : null);

      const isLegacyAuth = stored && (token === stored);
      if (!session && !isLegacyAuth)
        return new Response("Sign in to the app first, then hit Connect Google again.", { status: 401 });
      const c = await googleClient(env);
      if (!c) return new Response("Save your Google client ID and secret in Settings first.", { status: 400 });
      const state = uid() + uid();
      await env.TRIPS.put("g_state", state, { expirationTtl: 600 });
      const p = new URLSearchParams({
        client_id: c.id, redirect_uri: url.origin + "/google/callback", response_type: "code",
        scope: "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.readonly",
        access_type: "offline", prompt: "consent", state,
      });
      return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + p, 302);
    }
    if (url.pathname === "/google/callback" && request.method === "GET") {
      const c = await googleClient(env);
      const state = await env.TRIPS.get("g_state");
      if (!c || !state || url.searchParams.get("state") !== state)
        return new Response("This connection attempt expired - go back to Settings and hit Connect Google again.", { status: 400 });
      await env.TRIPS.delete("g_state");
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: c.id, client_secret: c.secret, code: url.searchParams.get("code") || "",
          grant_type: "authorization_code", redirect_uri: url.origin + "/google/callback",
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!d.refresh_token)
        return new Response("Google did not hand back a refresh token (" + (d.error_description || d.error || "cancelled") + "). Go back to Settings and try Connect Google again.", { status: 400 });
      await env.TRIPS.put("g_refresh", d.refresh_token);
      return new Response('<meta charset="utf-8"><body style="font-family:sans-serif;padding:40px;max-width:520px"><h2>Google connected &#10003;</h2><p>Calendar events and Gmail confirmations will flow into your trips on the next sync.</p><p><a href="/app">Back to the app</a></p>',
        { headers: { "Content-Type": "text/html" } });
    }
    // --- Companion view: a read-only page for ONE trip, authorised by its own
    // unguessable token (128-bit hex minted by POST /trips/share). PUBLIC by
    // design - you send this link to whoever travels with you. Revoking the
    // token (or deleting the trip) kills the page.
    if (url.pathname.startsWith("/t/") && request.method === "GET" && !url.pathname.includes("/files/")) {
      const tok = url.pathname.slice(3).replace(/\/+$/, "");
      if (!/^[a-f0-9]{32}$/.test(tok)) return new Response("Not found", { status: 404 });
      const shareRaw = await env.TRIPS.get("share:" + tok);
      let targetUid = "usr_admin";
      let targetTripId = null;
      let shareOpts = {};
      if (shareRaw) {
        try {
          const info = JSON.parse(shareRaw);
          targetUid = info.uid;
          targetTripId = info.tripId;
          shareOpts = { expiresAt: info.expiresAt || "", hideSensitive: Boolean(info.hideSensitive) };
        } catch(e) {}
      }
      const store = await loadStore(env, targetUid);
      const t = targetTripId ? store.trips[targetTripId] : Object.values(store.trips).find((x) => x.shareToken === tok);
      if (!t || t.shareToken !== tok) return new Response("This trip link is no longer active.", { status: 404 });
      if (!shareRaw && t.shareOpts) shareOpts = t.shareOpts;
      if (shareOpts.expiresAt && new Date(shareOpts.expiresAt).getTime() < Date.now()) {
        return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>連結已過期</title><body style="font-family:sans-serif;padding:48px 20px;text-align:center;background:#ECE7DC;color:#16130C"><h2>此行程分享連結已過期</h2><p>請向行程建立者重新索取最新分享連結。</p></body>', { status: 410, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      }
      const sharePageUrl = url.origin + "/t/" + encodeURIComponent(tok);
      return new Response(shareTripHtml(t, shareOpts, sharePageUrl), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    const shareFileMatch = url.pathname.match(/^\/t\/([a-zA-Z0-9]+)\/files\/([a-zA-Z0-9_-]+)\/?$/);
    if (shareFileMatch && request.method === "GET") {
      const tok = shareFileMatch[1], fid = shareFileMatch[2];
      let targetUid = "usr_admin", targetTripId = null, shareOpts = {};
      const shareRaw = await env.TRIPS.get("share:" + tok);
      if (shareRaw) {
        try {
          const info = JSON.parse(shareRaw);
          targetUid = info.uid;
          targetTripId = info.tripId;
          shareOpts = { expiresAt: info.expiresAt || "", hideSensitive: Boolean(info.hideSensitive) };
        } catch (e) {}
      }
      const store = await loadStore(env, targetUid);
      const t = targetTripId ? store.trips[targetTripId] : Object.values(store.trips).find((x) => x.shareToken === tok);
      if (!t || t.shareToken !== tok) return new Response("Not found", { status: 404 });
      if (!shareRaw && t.shareOpts) shareOpts = t.shareOpts;
      if (shareOpts.expiresAt && new Date(shareOpts.expiresAt).getTime() < Date.now()) {
        return new Response("Share link expired", { status: 410, headers: { "Cache-Control": "no-store" } });
      }
      const hideSens = Boolean(shareOpts.hideSensitive);
      const canShareAtt = (a) => Boolean(a && (hideSens ? (a.kind !== "ticket" && a.kind !== "pass") : ((a.kind !== "ticket" && a.kind !== "pass") || a.shareable === true || a.kind === "pass")));
      const logMedia = (t.logs || []).filter((lg) => lg && lg.shareable !== false).flatMap((lg) => lg.media || []);
      const allAtts = [...(t.attachments || []), ...((t.segments || []).flatMap((s) => s.attachments || []))];
      const ref = allAtts.find((a) => a && a.id === fid && canShareAtt(a))
        || logMedia.find((a) => a && a.id === fid && canShareAtt(a));
      if (!ref) return new Response("Forbidden or not found", { status: 404 });
      const hit = await readVaultFile(env, targetUid, fid);
      if (!hit) return new Response("Not found", { status: 404 });
      return serveVaultFileResponse(hit.meta, hit.bytes, url.searchParams.get("download") === "1");
    }
    // --- Calendar feed: one private ICS URL any calendar app can subscribe to
    // (Apple/Outlook/Google "from URL") - all trips with their plans, no OAuth
    // needed. Authorised by the feed token because calendar apps cannot send
    // headers; the token is minted by POST /ics/token.
    if (url.pathname === "/cal.ics" && request.method === "GET") {
      const tok = url.searchParams.get("t") || "";
      let targetUid = await env.TRIPS.get("ics_uid:" + tok);
      if (!targetUid) {
        const want = (await env.TRIPS.get("ics_token")) || "";
        if (want && tok === want) targetUid = "usr_admin";
      }
      if (!targetUid) return new Response("unauthorized", { status: 401 });
      const store = await loadStore(env, targetUid);
      return new Response(buildIcs(store), { headers: { "Content-Type": "text/calendar; charset=utf-8" } });
    }

    // --- Machine-readable Discovery (llms.txt, llms-full.txt, SKILL.md) ---
    if ((url.pathname === "/llms.txt" || url.pathname === "/api/llms.txt" || url.pathname === "/.well-known/llms.txt") && (request.method === "GET" || request.method === "HEAD")) {
      const body = LLMS_TXT.replace(/https:\/\/travel\.david888\.com/g, url.origin);
      return cors(new Response(request.method === "HEAD" ? null : body, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=0, must-revalidate",
          "ETag": `"v${API_VERSION}"`,
          "X-888travel-Version": API_VERSION
        }
      }));
    }
    if ((url.pathname === "/llms-full.txt" || url.pathname === "/api/llms-full.txt") && (request.method === "GET" || request.method === "HEAD")) {
      const body = LLMS_FULL_TXT.replace(/https:\/\/travel\.david888\.com/g, url.origin);
      return cors(new Response(request.method === "HEAD" ? null : body, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=0, must-revalidate",
          "ETag": `"v${API_VERSION}"`,
          "X-888travel-Version": API_VERSION
        }
      }));
    }
    if ((url.pathname === "/skill.md" || url.pathname === "/SKILL.md" || url.pathname === "/.well-known/skill.md") && (request.method === "GET" || request.method === "HEAD")) {
      const body = SKILL_MD.replace(/https:\/\/travel\.david888\.com/g, url.origin);
      const isMd = (request.headers.get("Accept") || "").includes("text/markdown");
      return cors(new Response(request.method === "HEAD" ? null : body, {
        headers: {
          "Content-Type": (isMd ? "text/markdown" : "text/plain") + "; charset=utf-8",
          "Cache-Control": "public, max-age=0, must-revalidate",
          "ETag": `"v${API_VERSION}"`,
          "X-888travel-Version": API_VERSION
        }
      }));
    }

    // --- Agent RESTful API v1 (/api/v1/*) ---
    if (url.pathname.startsWith("/api/v1/")) {
      const agentBlocked = await agentAuthGuard(request, env);
      if (agentBlocked) return cors(agentBlocked);
      const currentUid = (request.session && request.session.uid) || "usr_admin";

      // GET /api/v1/trips - List all trips
      if (url.pathname === "/api/v1/trips" && request.method === "GET") {
        const store = await loadStore(env, currentUid);
        const trips = Object.values(store.trips)
          .sort(cmpTripsByDate)
          .map(t => ({
            id: t.id,
            from: t.from || "",
            to: t.to || "",
            start: t.start || "",
            end: t.end || "",
            dateUndecided: isUndecidedTrip(t),
            days: tripDayCount(t),
            versionTag: t.versionTag || "",
            activeRoute: normRouteKey(t.activeRoute),
            dayRoutes: sanitizeDayRoutes(t.dayRoutes),
            label: t.label || "",
            notes: t.notes || "",
            timezone: t.timezone || "",
            homeTimezone: t.homeTimezone || "",
            currency: t.currency || "",
            ...(t.travelers > 0 ? { travelers: t.travelers } : {}),
            ...(t.budget != null && t.budget >= 0 ? { budget: t.budget } : {}),
            costSummary: computeTripCostSummary(t),
            photo: t.photo || "",
            links: t.links || [],
            attachments: t.attachments || [],
            logs: t.logs || [],
            deadlines: sanitizeDeadlinesList(t.deadlines || []),
            packing: sanitizePackingList(t.packing || []),
            shareOpts: t.shareOpts || null,
            updatedAt: t.updatedAt || null,
            segmentCount: (t.segments || []).length,
            segments: (t.segments || []).map(repairSegmentMapsCopy)
          }));
        return cors(json({ ok: true, count: trips.length, trips }));
      }

      // POST /api/v1/trips - Create new trip (supports dated trips and date-undecided multi-day drafts)
      if (url.pathname === "/api/v1/trips" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object") return cors(json({ error: "Invalid JSON request body" }, 400));
        const start = norm(body.start);
        const end = norm(body.end);
        const hasDates = isDate(start) && isDate(end);
        const undecided = Boolean(body.dateUndecided || !hasDates);
        const rawDays = parseInt(body.days, 10);
        if (!body.to || (!hasDates && !(rawDays >= 1))) {
          return cors(json({ error: "Missing required trip fields: 'to' plus either ('start' and 'end') or 'days' (>= 1) for undated drafts" }, 400));
        }
        const store = await loadStore(env, currentUid);
        const id = (body.id ? String(body.id).trim() : "") || uid();

        const initialSegs = (Array.isArray(body.segments) ? body.segments : [])
          .filter(s => s && typeof s === "object")
          .map(s => buildManualSegment(s))
          .sort(segCmp);

        const maxSegDay = initialSegs.reduce((mx, s) => s.unscheduled ? mx : Math.max(mx, s.endDay || s.day || 0), 0);
        const days = hasDates ? dayCountISO(start, end) : Math.max(1, rawDays || 0, maxSegDay || 0);
        const cleanDr = sanitizeDayRoutes(body.dayRoutes);
        const cleanPax = normTripTravelers(body.travelers ?? body.pax);
        const cleanBudget = normTripBudget(body.budget);

        store.trips[id] = {
          id,
          from: (body.from ? String(body.from).trim() : "").toUpperCase(),
          to: String(body.to).trim().toUpperCase(),
          start: undecided ? "" : start,
          end: undecided ? "" : end,
          dateUndecided: undecided,
          days,
          versionTag: body.versionTag ? String(body.versionTag).trim() : "",
          activeRoute: normRouteKey(body.activeRoute),
          ...(Object.keys(cleanDr).length ? { dayRoutes: cleanDr } : {}),
          label: body.label ? String(body.label).trim() : "",
          notes: body.notes ? String(body.notes).trim() : "",
          timezone: body.timezone ? String(body.timezone).trim() : "",
          homeTimezone: body.homeTimezone ? String(body.homeTimezone).trim() : "",
          currency: body.currency ? String(body.currency).trim().toUpperCase().slice(0, 8) : "",
          ...(cleanPax > 0 ? { travelers: cleanPax } : {}),
          ...(cleanBudget !== null ? { budget: cleanBudget } : {}),
          photo: body.photo ? String(body.photo).trim() : "",
          links: sanitizeLinksList(body.links),
          attachments: sanitizeAttachmentsList(body.attachments),
          logs: sanitizeLogsList(body.logs),
          ...(Array.isArray(body.deadlines) && body.deadlines.length ? { deadlines: sanitizeDeadlinesList(body.deadlines) } : {}),
          ...(Array.isArray(body.packing) && body.packing.length ? { packing: sanitizePackingList(body.packing) } : {}),
          segments: initialSegs,
          updatedAt: Date.now()
        };
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, trip: store.trips[id], costSummary: computeTripCostSummary(store.trips[id]) }, 201));
      }

      // POST /api/v1/trips/:id/segments - Append single or batch segments
      const segBatchMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/segments\/?$/);
      if (segBatchMatch && request.method === "POST") {
        const tripId = segBatchMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));

        const body = await request.json().catch(() => null);
        if (!body) return cors(json({ error: "Invalid JSON body" }, 400));
        const isArray = Array.isArray(body);
        const incoming = isArray ? body : (typeof body === "object" ? [body] : []);
        if (!incoming.length) return cors(json({ error: "At least one segment required" }, 400));

        t.segments = t.segments || [];
        const added = [];
        for (const item of incoming) {
          if (!item || !item.name) continue;
          const segObj = buildManualSegment(item);
          t.segments.push(segObj);
          if (isUndecidedTrip(t) && !segObj.unscheduled && (segObj.endDay || segObj.day)) {
            t.days = Math.max(tripDayCount(t), segObj.endDay || segObj.day);
          }
          added.push(segObj);
        }
        t.segments.sort(segCmp);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, count: added.length, segments: isArray ? added : added[0] }, 201));
      }

      // PUT /api/v1/trips/:id/segments/:sid - Update existing segment
      const segItemMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/segments\/([a-zA-Z0-9_-]+)\/?$/);
      if (segItemMatch && request.method === "PUT") {
        const tripId = segItemMatch[1], sid = segItemMatch[2];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const s = (t.segments || []).find(x => x.sid === sid);
        if (!s) return cors(json({ error: "Segment not found" }, 404));

        const body = await request.json().catch(() => ({}));
        if (body.type) s.type = ["flight", "hotel", "restaurant", "car", "ride", "rail", "hike", "other"].includes(body.type) ? body.type : s.type;
        if (body.name !== undefined) s.name = String(body.name).trim();
        if (body.address !== undefined) s.address = String(body.address).trim();
        if (body.note !== undefined) s.note = String(body.note).trim();
        if (body.start !== undefined) s.start = String(body.start).slice(0, 16);
        if (body.end !== undefined) s.end = String(body.end).slice(0, 16);
        if (body.day !== undefined) {
          const pd = Number(body.day);
          if (!Number.isInteger(pd) || pd < 1) {
            return cors(json({ error: "Invalid 'day' value (integer >= 1 required)" }, 400));
          }
          s.day = pd;
          if (s.endDay && s.endDay <= s.day) delete s.endDay;
        }
        if (body.endDay !== undefined) {
          if (body.endDay === null || body.endDay === "") {
            delete s.endDay;
          } else {
            const ed = Number(body.endDay);
            if (!Number.isInteger(ed) || ed < 1) {
              return cors(json({ error: "Invalid 'endDay' value (integer >= 1 required)" }, 400));
            }
            if (ed > (s.day || 1)) s.endDay = ed; else delete s.endDay;
          }
        }
        if (body.startTime !== undefined) s.startTime = normTime(body.startTime);
        if (body.endTime !== undefined) s.endTime = normTime(body.endTime);
        if (body.conf !== undefined) s.conf = String(body.conf).trim();
        if (body.rating !== undefined) s.rating = body.rating;
        if (body.userRatingsTotal !== undefined) s.userRatingsTotal = body.userRatingsTotal;
        if (body.openNow !== undefined) s.openNow = body.openNow;
        if (body.placeId !== undefined) s.placeId = body.placeId ? String(body.placeId).trim() : "";
        if (body.mapsUrl !== undefined) {
          const rawMu = body.mapsUrl === null ? "" : String(body.mapsUrl).trim();
          const fixedMu = rawMu ? repairMapsUrl(rawMu, { name: s.name, address: s.address, placeId: s.placeId, gpx: s.gpx, onlyNormalizeExisting: true }) : "";
          s.mapsUrl = fixedMu ? fixedMu.slice(0, 600) : "";
        } else if (s.mapsUrl && (body.name !== undefined || body.address !== undefined || body.placeId !== undefined)) {
          const fixedMu = repairMapsUrl(s.mapsUrl, { name: s.name, address: s.address, placeId: s.placeId, gpx: s.gpx, onlyNormalizeExisting: true });
          s.mapsUrl = fixedMu ? fixedMu.slice(0, 600) : "";
        }
        if (body.videoUrl !== undefined) {
          const vu = String(body.videoUrl || "").trim();
          if (/^https?:\/\/\S+/i.test(vu)) s.videoUrl = vu.slice(0, 600);
          else delete s.videoUrl;
        }
        if (body.gpx === null) {
          delete s.gpx;
        } else if (body.gpx && typeof body.gpx === "object") {
          const cleanGpx = sanitizeGpxPayload(body.gpx);
          if (cleanGpx) s.gpx = cleanGpx;
        }
        if (body.attachments === null) {
          delete s.attachments;
        } else if (Array.isArray(body.attachments)) {
          s.attachments = sanitizeAttachmentsList(body.attachments);
        }
        if (body.links === null) {
          delete s.links;
        } else if (Array.isArray(body.links)) {
          s.links = sanitizeLinksList(body.links);
        }
        if (body.menu === null) {
          delete s.menu;
        } else if (body.menu && typeof body.menu === "object") {
          const cleanMenu = sanitizeMenuPayload(body.menu);
          if (cleanMenu) s.menu = cleanMenu;
        }
        const spotsIn = body.spots !== undefined ? body.spots : (body.waypoints !== undefined ? body.waypoints : (body.pins !== undefined ? body.pins : body.navPoints));
        if (spotsIn === null) {
          delete s.spots;
        } else if (Array.isArray(spotsIn)) {
          const cleanSpots = sanitizeSpotsList(spotsIn);
          if (cleanSpots.length) s.spots = cleanSpots;
          else delete s.spots;
        }
        if (body.route !== undefined) {
          const rt = normRouteKey(body.route);
          if (rt) s.route = rt;
          else delete s.route;
        }
        if (body.deadlines === null) {
          delete s.deadlines;
        } else if (Array.isArray(body.deadlines)) {
          const cleanDl = sanitizeDeadlinesList(body.deadlines);
          if (cleanDl.length) s.deadlines = cleanDl; else delete s.deadlines;
        }
        if (body.cost === null) {
          delete s.cost;
        } else if (body.cost && typeof body.cost === "object") {
          const cleanCost = sanitizeCostPayload(body.cost);
          if (cleanCost) s.cost = cleanCost; else delete s.cost;
        }
        if (body.liveStatus !== undefined) {
          const ls = normLiveStatus(body.liveStatus);
          if (ls) s.liveStatus = ls; else delete s.liveStatus;
        }
        if (body.actualAt !== undefined) {
          const act = String(body.actualAt || "").trim().slice(0, 16);
          if (act) s.actualAt = act; else delete s.actualAt;
        }
        if (body.unscheduled === true) {
          s.unscheduled = true;
          s.start = "";
          s.end = "";
          delete s.day;
          delete s.endDay;
          delete s.startTime;
          delete s.endTime;
        } else if (body.unscheduled === false) {
          delete s.unscheduled;
        } else if ((body.start && /^\d{4}-\d{2}-\d{2}/.test(String(body.start))) || (body.day !== undefined && body.day !== null && Number(body.day) >= 1)) {
          delete s.unscheduled;
        }
        s.source = "manual";

        if (body.fallback === null) {
          delete s.fallback;
        } else if (body.fallback && typeof body.fallback === "object" && body.fallback.name) {
          const fbName = String(body.fallback.name).trim();
          const fbAddr = body.fallback.address ? String(body.fallback.address).trim() : "";
          const fbPid = body.fallback.placeId ? String(body.fallback.placeId).trim() : "";
          const fbRawUrl = body.fallback.mapsUrl ? String(body.fallback.mapsUrl).trim() : "";
          const fbFixedUrl = fbRawUrl ? repairMapsUrl(fbRawUrl, { name: fbName, address: fbAddr, placeId: fbPid, onlyNormalizeExisting: true }).slice(0, 600) : "";
          s.fallback = {
            name: fbName,
            address: fbAddr,
            note: body.fallback.note ? String(body.fallback.note).trim() : "",
            mapsUrl: fbFixedUrl,
            rating: body.fallback.rating !== undefined ? body.fallback.rating : null,
            userRatingsTotal: body.fallback.userRatingsTotal !== undefined ? body.fallback.userRatingsTotal : null,
            openNow: body.fallback.openNow !== undefined ? body.fallback.openNow : null,
            placeId: fbPid
          };
        }

        if (isUndecidedTrip(t) && !s.unscheduled && (s.endDay || s.day)) {
          t.days = Math.max(tripDayCount(t), s.endDay || s.day);
        }
        t.segments.sort(segCmp);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, segment: s }));
      }

      // DELETE /api/v1/trips/:id/segments/:sid - Delete segment with tombstoning
      if (segItemMatch && request.method === "DELETE") {
        const tripId = segItemMatch[1], sid = segItemMatch[2];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const s = (t.segments || []).find(x => x.sid === sid);
        if (!s) return cors(json({ error: "Segment not found" }, 404));

        store.deletedSegs = store.deletedSegs || {};
        if (s.conf) store.deletedSegs[s.conf] = Date.now();
        t.segments = (t.segments || []).filter(x => x.sid !== sid);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, deleted: true, sid }));
      }

      // POST /api/v1/trips/:id/set-dates - Lock a departure date on an undecided trip and map Day N segments
      const setDatesMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/set-dates\/?$/);
      if (setDatesMatch && request.method === "POST") {
        const tripId = setDatesMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const body = await request.json().catch(() => ({}));
        const start = norm(body.start);
        const end = norm(body.end);
        if (!isDate(start)) return cors(json({ error: "Valid 'start' date (YYYY-MM-DD) is required" }, 400));
        if (end && (!isDate(end) || end < start)) return cors(json({ error: "'end' date must be on or after 'start'" }, 400));
        applyStartDateToTrip(t, start, end || "");
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, trip: t }));
      }

      // Single trip routes: /api/v1/trips/:id
      const tripMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/?$/);
      if (tripMatch) {
        const tripId = tripMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];

        // GET /api/v1/trips/:id
        if (request.method === "GET") {
          if (!t) return cors(json({ error: "Trip not found" }, 404));
          return cors(json({ ok: true, trip: t, costSummary: computeTripCostSummary(t) }));
        }

        // PUT /api/v1/trips/:id
        if (request.method === "PUT") {
          if (!t) return cors(json({ error: "Trip not found" }, 404));
          const body = await request.json().catch(() => ({}));
          if (body.from !== undefined) t.from = String(body.from).trim().toUpperCase();
          if (body.to !== undefined) t.to = String(body.to).trim().toUpperCase();
          if (body.label !== undefined) t.label = String(body.label).trim();
          if (body.notes !== undefined) t.notes = String(body.notes).trim();
          if (body.timezone !== undefined) t.timezone = String(body.timezone).trim();
          if (body.homeTimezone !== undefined) t.homeTimezone = String(body.homeTimezone).trim();
          if (body.currency !== undefined) t.currency = String(body.currency).trim().toUpperCase().slice(0, 8);
          if (body.travelers !== undefined || body.pax !== undefined) {
            const np = normTripTravelers(body.travelers !== undefined ? body.travelers : body.pax);
            if (np > 0) t.travelers = np;
            else delete t.travelers;
          }
          if (body.budget !== undefined) {
            const nb = normTripBudget(body.budget);
            if (nb !== null) t.budget = nb;
            else delete t.budget;
          }
          if (body.photo !== undefined) t.photo = String(body.photo).trim();
          if (body.versionTag !== undefined) t.versionTag = String(body.versionTag).trim();
          if (body.activeRoute !== undefined) t.activeRoute = normRouteKey(body.activeRoute);
          if (body.dayRoutes === null) {
            delete t.dayRoutes;
          } else if (body.dayRoutes && typeof body.dayRoutes === "object" && !Array.isArray(body.dayRoutes)) {
            const rawKeys = Object.keys(body.dayRoutes);
            if (!rawKeys.length) {
              delete t.dayRoutes;
            } else {
              const mergedDr = sanitizeDayRoutes(t.dayRoutes, t);
              for (const rk of rawKeys) {
                const nk = normDayRouteKey(rk, t);
                if (!nk) continue;
                const rv = normRouteKey(body.dayRoutes[rk]);
                if (rv) mergedDr[nk] = rv;
                else delete mergedDr[nk];
              }
              if (Object.keys(mergedDr).length) t.dayRoutes = mergedDr;
              else delete t.dayRoutes;
            }
          }
          if (body.links !== undefined) t.links = sanitizeLinksList(body.links);
          if (body.attachments !== undefined) t.attachments = sanitizeAttachmentsList(body.attachments);
          if (body.logs !== undefined) t.logs = sanitizeLogsList(body.logs);
          if (body.deadlines !== undefined) t.deadlines = body.deadlines === null ? [] : sanitizeDeadlinesList(body.deadlines);
          if (body.packing !== undefined) t.packing = body.packing === null ? [] : sanitizePackingList(body.packing);
          let pendingCalDelete = "";
          if (body.dateUndecided === true) {
            if (!isUndecidedTrip(t)) {
              pendingCalDelete = t.calEventId || "";
              delete t.calEventId;
              convertTripToUndecided(t, body.days);
            } else if (body.days !== undefined) {
              const d = Math.max(1, parseInt(body.days, 10) || 1);
              t.days = d;
              clampDraftSegments(t, d);
            }
          } else if (body.start !== undefined || body.end !== undefined) {
            const ns = body.start !== undefined ? norm(body.start) : t.start;
            const ne = body.end !== undefined ? norm(body.end) : t.end;
            if (body.start !== undefined && ns !== "" && !isDate(ns)) {
              return cors(json({ error: "Invalid 'start' date (YYYY-MM-DD required)" }, 400));
            }
            if (body.end !== undefined && ne !== "" && !isDate(ne)) {
              return cors(json({ error: "Invalid 'end' date (YYYY-MM-DD required)" }, 400));
            }
            if (isDate(ns) && isDate(ne)) {
              if (ne < ns) return cors(json({ error: "'end' date must be on or after 'start'" }, 400));
              if (isUndecidedTrip(t)) applyStartDateToTrip(t, ns, ne);
              else { t.start = ns; t.end = ne; t.dateUndecided = false; t.days = dayCountISO(ns, ne); }
            } else if (isDate(ns) && isUndecidedTrip(t)) {
              applyStartDateToTrip(t, ns, "");
            } else {
              pendingCalDelete = t.calEventId || "";
              delete t.calEventId;
              if (!isUndecidedTrip(t) && (!isDate(ns) || !isDate(ne))) {
                convertTripToUndecided(t, body.days);
              }
              t.start = ns;
              t.end = ne;
              t.dateUndecided = !isDate(ns) || !isDate(ne);
            }
          } else if (body.days !== undefined) {
            const d = parseInt(body.days, 10);
            if (d >= 1) {
              t.days = d;
              if (isUndecidedTrip(t)) clampDraftSegments(t, d);
            }
          }
          t.updatedAt = Date.now();
          if (pendingCalDelete && currentUid === "usr_admin") {
            await queueCalendarDeleteBeforeSave(env, pendingCalDelete);
          }
          try {
            await saveStore(env, store, currentUid);
          } catch (saveErr) {
            if (pendingCalDelete && currentUid === "usr_admin") {
              await rollbackCalendarQueueIfStillDated(env, currentUid, pendingCalDelete).catch(() => {});
            }
            throw saveErr;
          }
          if (pendingCalDelete && currentUid === "usr_admin") {
            ctx.waitUntil(deleteCalendarEventQueued(env, pendingCalDelete));
          }
          return cors(json({ ok: true, trip: t }));
        }

        // DELETE /api/v1/trips/:id
        if (request.method === "DELETE") {
          if (!t) return cors(json({ error: "Trip not found" }, 404));
          if (t.shareToken) await env.TRIPS.delete("share:" + t.shareToken);
          delete store.trips[tripId];
          await saveStore(env, store, currentUid);
          return cors(json({ ok: true, deleted: true, id: tripId }));
        }
      }

      // GET /api/v1/deadlines - Global & per-trip deadline radar (incl. unpaid cost dueDate & document expiry)
      if (url.pathname === "/api/v1/deadlines" && request.method === "GET") {
        const store = await loadStore(env, currentUid);
        const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get("days") || "30", 10) || 30));
        const includeDone = url.searchParams.get("includeDone") === "1" || url.searchParams.get("includeDone") === "true";
        const tripId = (url.searchParams.get("tripId") || "").trim();
        const deadlines = collectAllDeadlines(store, { days, includeDone, tripId });
        const overdueCount = deadlines.filter((d) => d.overdue).length;
        return cors(json({ ok: true, days, count: deadlines.length, overdueCount, deadlines }));
      }

      // POST /api/v1/deadlines - Add deadline to trip or segment
      if (url.pathname === "/api/v1/deadlines" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object") return cors(json({ error: "Invalid JSON body" }, 400));
        const tripId = String(body.tripId || "").trim();
        const sid = String(body.sid || "").trim();
        if (!tripId) return cors(json({ error: "tripId is required" }, 400));
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const item = sanitizeDeadlineItem(body, 0);
        if (!item) return cors(json({ error: "Valid 'at' date (YYYY-MM-DD or YYYY-MM-DDTHH:mm) is required" }, 400));
        if (sid) {
          const s = (t.segments || []).find((x) => x.sid === sid);
          if (!s) return cors(json({ error: "Segment not found" }, 404));
          s.deadlines = sanitizeDeadlinesList([...(s.deadlines || []), item]);
        } else {
          t.deadlines = sanitizeDeadlinesList([...(t.deadlines || []), item]);
        }
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, deadline: item }, 201));
      }

      // PATCH / DELETE /api/v1/deadlines/:did
      const dlMatch = url.pathname.match(/^\/api\/v1\/deadlines\/([a-zA-Z0-9_-]+)\/?$/);
      if (dlMatch && (request.method === "PATCH" || request.method === "PUT" || request.method === "DELETE")) {
        const did = dlMatch[1];
        const store = await loadStore(env, currentUid);
        let found = null, targetTrip = null;
        for (const t of Object.values(store.trips || {})) {
          const tList = Array.isArray(t.deadlines) ? t.deadlines : [];
          const tIdx = tList.findIndex((x) => x && x.did === did);
          if (tIdx >= 0) {
            targetTrip = t;
            if (request.method === "DELETE") { t.deadlines.splice(tIdx, 1); found = { did, deleted: true }; }
            else found = t.deadlines[tIdx];
            break;
          }
          for (const s of (t.segments || [])) {
            const sList = Array.isArray(s.deadlines) ? s.deadlines : [];
            const sIdx = sList.findIndex((x) => x && x.did === did);
            if (sIdx >= 0) {
              targetTrip = t;
              if (request.method === "DELETE") { s.deadlines.splice(sIdx, 1); found = { did, deleted: true }; }
              else found = s.deadlines[sIdx];
              break;
            }
          }
          if (targetTrip) break;
        }
        if (!targetTrip || !found) return cors(json({ error: "Deadline not found" }, 404));
        if (request.method !== "DELETE") {
          const body = await request.json().catch(() => ({}));
          if (body.done !== undefined) found.done = Boolean(body.done);
          if (body.type !== undefined) found.type = normDeadlineType(body.type);
          if (body.note !== undefined) found.note = String(body.note || "").trim().slice(0, 240);
          if (body.at !== undefined && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(String(body.at).trim())) found.at = String(body.at).trim().slice(0, 16);
        }
        targetTrip.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, deadline: found }));
      }

      // GET / PUT /api/v1/documents - Traveler document expiry records (passport, driver license, insurance)
      if (url.pathname === "/api/v1/documents") {
        const store = await loadStore(env, currentUid);
        if (request.method === "GET") {
          const documents = sanitizeDocumentsList(store.documents || []);
          return cors(json({ ok: true, count: documents.length, documents }));
        }
        if (request.method === "PUT" || request.method === "POST") {
          const body = await request.json().catch(() => null);
          const list = Array.isArray(body) ? body : (body && Array.isArray(body.documents) ? body.documents : null);
          if (!list) return cors(json({ error: "Expected documents array or { documents: [...] }" }, 400));
          store.documents = sanitizeDocumentsList(list);
          await saveStore(env, store, currentUid);
          return cors(json({ ok: true, count: store.documents.length, documents: store.documents }));
        }
      }

      // POST /api/v1/trips/:id/validate - Itinerary feasibility check (overlap, sunset, transfers, docs, optional Places hours)
      const validateMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/validate\/?$/);
      if (validateMatch && request.method === "POST") {
        const tripId = validateMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const body = await request.json().catch(() => ({}));
        const checkPlaces = Boolean((body && body.checkPlaces) || url.searchParams.get("checkPlaces") === "1");
        const route = (body && body.route !== undefined) ? String(body.route || "") : (url.searchParams.get("route") || "");
        const issues = await validateTripItinerary(t, store.documents || [], env, { checkPlaces, route });
        const costSummary = computeTripCostSummary(t);
        const errorCount = issues.filter((x) => x.severity === "error").length;
        const warnCount = issues.filter((x) => x.severity === "warn").length;
        return cors(json({
          ok: true,
          valid: errorCount === 0,
          errorCount,
          warnCount,
          issues,
          costSummary
        }));
      }

      // GET / PUT /api/v1/trips/:id/packing - Packing checklist
      const packingMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/packing\/?$/);
      if (packingMatch && (request.method === "GET" || request.method === "PUT")) {
        const tripId = packingMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        if (request.method === "GET") {
          return cors(json({ ok: true, packing: sanitizePackingList(t.packing || []) }));
        }
        const body = await request.json().catch(() => null);
        const itemsIn = Array.isArray(body) ? body : (body && Array.isArray(body.items) ? body.items : (body && Array.isArray(body.packing) ? body.packing : null));
        if (!itemsIn) return cors(json({ error: "Expected items array or { items: [...] }" }, 400));
        t.packing = sanitizePackingList(itemsIn);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, packing: t.packing }));
      }

      // POST /api/v1/trips/:id/clone-template - Clone existing trip as reusable undated template
      const cloneTplMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/clone-template\/?$/);
      if (cloneTplMatch && request.method === "POST") {
        const tripId = cloneTplMatch[1];
        const store = await loadStore(env, currentUid);
        const src = store.trips[tripId];
        if (!src) return cors(json({ error: "Trip not found" }, 404));
        const body = await request.json().catch(() => ({}));
        const tpl = cloneTripAsTemplate(src, body && body.label, body && body.versionTag);
        store.trips[tpl.id] = tpl;
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, trip: tpl }, 201));
      }

      // POST /api/v1/trips/:id/share - Mint/update/revoke companion read-only share link
      const shareApiMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/share\/?$/);
      if (shareApiMatch && request.method === "POST") {
        const tripId = shareApiMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const rawB = await request.json().catch(() => null);
        const body = (rawB && typeof rawB === "object" && !Array.isArray(rawB)) ? rawB : {};
        if (body.revoke) {
          if (t.shareToken) await env.TRIPS.delete("share:" + t.shareToken);
          delete t.shareToken;
          delete t.shareOpts;
          t.updatedAt = Date.now();
          await saveStore(env, store, currentUid);
          return cors(json({ ok: true, revoked: true }));
        }
        if (!t.shareToken) t.shareToken = randHex(16);
        let expiresAt = "";
        if (body.expiresAt === null || body.expiresDays === null || body.expiresDays === 0) expiresAt = "";
        else if (body.expiresAt !== undefined && body.expiresAt !== "") {
          const dt = new Date(body.expiresAt);
          if (!Number.isFinite(dt.getTime())) return cors(json({ error: "invalid expiresAt" }, 400));
          expiresAt = dt.toISOString();
        } else if (body.expiresDays !== undefined && body.expiresDays !== "") {
          const days = Number(body.expiresDays);
          if (!Number.isFinite(days) || days < 0 || days > 36500) return cors(json({ error: "expiresDays must be 0..36500" }, 400));
          expiresAt = days === 0 ? "" : new Date(Date.now() + days * 86400000).toISOString();
        } else if (t.shareOpts && t.shareOpts.expiresAt) expiresAt = t.shareOpts.expiresAt;
        const hideSensitive = body.hideSensitive !== undefined ? Boolean(body.hideSensitive) : Boolean(t.shareOpts && t.shareOpts.hideSensitive);
        t.shareOpts = { ...(expiresAt ? { expiresAt } : {}), ...(hideSensitive ? { hideSensitive: true } : {}) };
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        await env.TRIPS.put("share:" + t.shareToken, JSON.stringify({ uid: currentUid, tripId: t.id, ...t.shareOpts }));
        return cors(json({ ok: true, url: url.origin + "/t/" + t.shareToken, ...t.shareOpts }));
      }

      // GET /api/v1/status - Instance health, versions, and integrations
      if (url.pathname === "/api/v1/status" && request.method === "GET") {
        const store = await loadStore(env, currentUid);
        const llm = await getLLMConfig(env, currentUid);
        const places = await getGooglePlacesConfig(env);
        const gClient = await googleClient(env);
        const gRefresh = env.GOOGLE_REFRESH_TOKEN || (await env.TRIPS.get("g_refresh")) || "";
        const resend = await getResendConfig(env);
        const trips = Object.values(store.trips);
        const now = new Date().toISOString().slice(0, 10);
        const upcoming = trips.filter(t => !isUndecidedTrip(t) && (t.end || t.start) >= now).length;
        const draftTrips = trips.filter(isUndecidedTrip).length;
        const dls = collectAllDeadlines(store, { days: 30, includeDone: false });
        return cors(json({
          ok: true,
          service: "888travel",
          version: API_VERSION,
          instance: url.origin,
          serverTime: new Date().toISOString(),
          totalTrips: trips.length,
          upcomingTrips: upcoming,
          draftTrips,
          totalWishes: (store.wishes || []).length,
          upcomingDeadlinesCount: dls.length,
          overdueDeadlinesCount: dls.filter((d) => d.overdue).length,
          capabilities: [
            "trips_crud",
            "gpx_hiking",
            "gpx_ep_effort_point",
            "trail_video",
            "tickets_pass",
            "dual_timezone",
            "fx_rates",
            "field_logs",
            "multi_spot_nav",
            "macro_routes_rain_plan",
            "per_day_route_switching",
            "weather_rain_auto_switch",
            "unscheduled_pocket",
            "taiwan_open_data",
            "files_vault",
            "multimodal_ingest",
            "reference_links",
            "restaurant_menu_preorder",
            "markdown_export",
            "deadlines_radar",
            "cost_tracking",
            "per_person_budget_rollups",
            "cash_only_reminder",
            "local_currency_fx_conversion",
            "destination_tip_culture",
            "documents_expiry",
            "share_privacy_ttl",
            "readonly_share_timeline",
            "itinerary_validate",
            "offline_bundle",
            "packing_list",
            "template_clone",
            "today_live_status"
          ],
          docs: {
            version: API_VERSION,
            llmsTxt: url.origin + "/llms.txt",
            llmsFullTxt: url.origin + "/llms-full.txt",
            skillMd: url.origin + "/skill.md"
          },
          integrations: {
            llm: { configured: !!llm.apiKey, provider: llm.provider, model: llm.model, fallbackModel: llm.fallbackModel || null },
            googlePlaces: { configured: places.configured },
            googleCalendar: { configured: !!(gClient && gRefresh) },
            resend: { configured: !!resend.apiKey }
          }
        }));
      }

      // POST /api/v1/trips/:id/segments/:sid/swap-fallback - 1-Click Contingency Swap
      const swapMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/segments\/([a-zA-Z0-9_-]+)\/swap-fallback\/?$/);
      if (swapMatch && request.method === "POST") {
        const tripId = swapMatch[1], sid = swapMatch[2];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const s = (t.segments || []).find(x => x.sid === sid);
        if (!s) return cors(json({ error: "Segment not found" }, 404));
        if (!s.fallback || !s.fallback.name) {
          return cors(json({ error: "No contingency fallback plan configured for this segment" }, 400));
        }
        const oldPrimary = {
          name: s.name,
          address: s.address || "",
          note: s.note || "",
          mapsUrl: s.mapsUrl ? repairMapsUrl(s.mapsUrl, { name: s.name, address: s.address, placeId: s.placeId, gpx: s.gpx, onlyNormalizeExisting: true }) : "",
          rating: s.rating !== undefined ? s.rating : null,
          userRatingsTotal: s.userRatingsTotal !== undefined ? s.userRatingsTotal : null,
          openNow: s.openNow !== undefined ? s.openNow : null,
          placeId: s.placeId || ""
        };
        s.name = s.fallback.name;
        s.address = s.fallback.address || "";
        s.note = s.fallback.note || "";
        s.mapsUrl = s.fallback.mapsUrl ? repairMapsUrl(s.fallback.mapsUrl, { name: s.fallback.name, address: s.fallback.address, placeId: s.fallback.placeId, onlyNormalizeExisting: true }) : "";
        s.rating = s.fallback.rating !== undefined ? s.fallback.rating : null;
        s.userRatingsTotal = s.fallback.userRatingsTotal !== undefined ? s.fallback.userRatingsTotal : null;
        s.openNow = s.fallback.openNow !== undefined ? s.fallback.openNow : null;
        s.placeId = s.fallback.placeId || "";
        s.fallback = oldPrimary;
        s.source = "manual";
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, swapped: true, segment: s }));
      }

      // POST /api/v1/places/search - Google Places Text Search
      if (url.pathname === "/api/v1/places/search" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const query = ((body && body.query) || "").trim();
        const lang = ((body && body.language) || "zh-TW").trim();
        const result = await searchGooglePlaces(env, query, lang);
        if (!result.ok) return cors(json(result, result.status || 400));
        return cors(json(result));
      }

      // POST /api/v1/places/details - Google Places Details
      if (url.pathname === "/api/v1/places/details" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const placeId = ((body && body.placeId) || "").trim();
        const lang = ((body && body.language) || "zh-TW").trim();
        const result = await getGooglePlaceDetails(env, placeId, lang);
        if (!result.ok) return cors(json(result, result.status || 400));
        return cors(json(result));
      }

      // GET /api/v1/taiwan/travel - Live Taiwan Tourism Administration Open Data (Attractions, Activities, Trails, etc.)
      if (url.pathname === "/api/v1/taiwan/travel" && request.method === "GET") {
        const result = await taiwanTourismSearch({
          type: url.searchParams.get("type") || "Attraction",
          q: url.searchParams.get("q") || "",
          sort: url.searchParams.get("sort") || "id",
          dir: url.searchParams.get("dir") || "descending",
          page: url.searchParams.get("page") || "1"
        });
        return cors(json(result, result.ok ? 200 : 502));
      }
      if (url.pathname === "/api/v1/taiwan/travel/detail" && request.method === "GET") {
        const id = (url.searchParams.get("id") || "").trim();
        const result = await taiwanTourismDetail(id);
        return cors(json(result, result.ok ? 200 : (result.status || 400)));
      }
      if (url.pathname === "/api/v1/taiwan/photo" && request.method === "GET") {
        const q = (url.searchParams.get("q") || "").trim();
        const result = await taiwanMediaPhotos(q);
        return cors(json(result, result.ok ? 200 : 400));
      }

      // GET /api/v1/wishes - List Wishlist Radar items
      if (url.pathname === "/api/v1/wishes" && request.method === "GET") {
        const store = await loadStore(env, currentUid);
        const wishes = store.wishes || [];
        return cors(json({ ok: true, count: wishes.length, wishes }));
      }

      // POST /api/v1/wishes - Add or update Wishlist Radar item
      if (url.pathname === "/api/v1/wishes" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object") return cors(json({ error: "Invalid JSON body" }, 400));
        const store = await loadStore(env, currentUid);
        store.wishes = store.wishes || [];
        const id = body.id || uid();
        const wishItem = {
          id,
          from: (body.from || "").toUpperCase(),
          dest: String(body.dest || body.to || "").trim(),
          days: String(body.days || "").trim(),
          month: String(body.month || "").trim(),
          budget: String(body.budget || "").trim(),
          note: String(body.note || "").trim(),
          updatedAt: Date.now()
        };
        const idx = store.wishes.findIndex(w => w.id === id);
        if (idx >= 0) store.wishes[idx] = wishItem;
        else store.wishes.push(wishItem);
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, wish: wishItem }, 201));
      }

      // DELETE /api/v1/wishes/:id - Delete Wishlist Radar item
      const wishDelMatch = url.pathname.match(/^\/api\/v1\/wishes\/([a-zA-Z0-9_-]+)\/?$/);
      if (wishDelMatch && request.method === "DELETE") {
        const wishId = wishDelMatch[1];
        const store = await loadStore(env, currentUid);
        store.wishes = store.wishes || [];
        const before = store.wishes.length;
        store.wishes = store.wishes.filter(w => w.id !== wishId);
        if (store.wishes.length !== before) {
          await saveStore(env, store, currentUid);
        }
        return cors(json({ ok: true, deleted: true, id: wishId }));
      }

      // POST /api/v1/sync - Trigger on-demand sync of Google Calendar & Gmail
      if (url.pathname === "/api/v1/sync" && request.method === "POST") {
        if (currentUid !== "usr_admin") {
          return cors(json({ error: "Google Calendar & Gmail sync is restricted to administrator" }, 403));
        }
        const only = url.searchParams.get("only") || "";
        const stats = await runSync(env, only);
        return cors(json({ ok: true, syncStats: stats }));
      }

      // GET /api/v1/backups - List cloud snapshot backups
      if (url.pathname === "/api/v1/backups" && request.method === "GET") {
        if (currentUid !== "usr_admin") {
          return cors(json({ error: "System snapshots are restricted to administrator" }, 403));
        }
        const out = [];
        for (const slot of ["0", "1", "2", "3", "pre"]) {
          const raw = await env.TRIPS.get("backup:" + slot);
          if (!raw) continue;
          try {
            const b = JSON.parse(raw);
            const s = JSON.parse(b.raw);
            out.push({ slot, at: b.at, trips: Object.keys(s.trips || {}).length });
          } catch (e) {}
        }
        out.sort((a, b) => b.at - a.at);
        return cors(json({ ok: true, backups: out }));
      }

      // GET /api/v1/export - Full JSON export
      if (url.pathname === "/api/v1/export" && request.method === "GET") {
        const store = await loadStore(env, currentUid);
        const home = (await env.TRIPS.get("home")) || "TPE";
        const homeTz = (await env.TRIPS.get("home_tz")) || "Asia/Taipei";
        return cors(json({
          version: 2,
          exportedAt: new Date().toISOString(),
          home,
          homeTz,
          trips: Object.values(store.trips)
            .sort((a, b) => ((a.start || "") < (b.start || "") ? -1 : 1))
            .map((t) => ({ ...t, segments: (t.segments || []).map(repairSegmentMapsCopy) })),
          wishes: store.wishes || [],
          documents: sanitizeDocumentsList(store.documents || [])
        }));
      }

      // POST /api/v1/copilot/chat - AI Travel Copilot Chat with active trip context
      if (url.pathname === "/api/v1/copilot/chat" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const rawMessages = Array.isArray(body && body.messages) ? body.messages : [];
        const currentTripId = ((body && body.currentTripId) || "").trim();
        const result = await dispatchAiChat(env, rawMessages, currentTripId, currentUid);
        if (!result.ok) return cors(json(result, result.status || 400));
        return cors(json(result));
      }

      // GET /api/v1/files - List stored files in KV File Vault (optional ?tripId=)
      if (url.pathname === "/api/v1/files" && request.method === "GET") {
        const tripId = (url.searchParams.get("tripId") || "").trim();
        const files = await listVaultFiles(env, currentUid, tripId);
        return cors(json({ ok: true, count: files.length, files }));
      }

      // POST /api/v1/files - Upload file (multipart/form-data OR JSON { name, mime, contentBase64|text, kind, tripId, sid, note })
      if (url.pathname === "/api/v1/files" && request.method === "POST") {
        try {
          const ct = (request.headers.get("Content-Type") || "").toLowerCase();
          let fileName = "", mime = "", bytes = null, kind = "other", note = "", tripId = "", sid = "", parseGpx = true, shareable = undefined;
          if (ct.includes("multipart/form-data")) {
            const fd = await request.formData();
            const f = fd.get("file");
            if (!f || typeof f === "string") return cors(json({ error: "Missing 'file' field in multipart/form-data" }, 400));
            fileName = f.name || String(fd.get("name") || "upload.bin");
            mime = f.type || String(fd.get("mime") || "application/octet-stream");
            bytes = new Uint8Array(await f.arrayBuffer());
            kind = String(fd.get("kind") || "other");
            note = String(fd.get("note") || "");
            tripId = String(fd.get("tripId") || "");
            sid = String(fd.get("sid") || "");
            parseGpx = fd.get("parseGpx") !== "false";
            if (fd.get("shareable") !== null) shareable = fd.get("shareable") === "true";
          } else {
            const body = await request.json().catch(() => null);
            if (!body || typeof body !== "object") return cors(json({ error: "Invalid request body" }, 400));
            fileName = String(body.name || body.fileName || "file.txt");
            mime = String(body.mime || body.mimeType || (fileName.endsWith(".md") ? "text/markdown" : (fileName.endsWith(".gpx") ? "application/gpx+xml" : "text/plain")));
            if (body.contentBase64) bytes = base64ToUint8(body.contentBase64);
            else if (typeof body.text === "string") bytes = new TextEncoder().encode(body.text);
            else return cors(json({ error: "Provide 'contentBase64' or 'text' (or upload multipart/form-data)" }, 400));
            kind = String(body.kind || "other");
            note = String(body.note || "");
            tripId = String(body.tripId || "");
            sid = String(body.sid || "");
            parseGpx = body.parseGpx !== false;
            if (body.shareable !== undefined) shareable = Boolean(body.shareable);
          }
          const lowerFn = fileName.toLowerCase();
          if ((lowerFn.endsWith(".gpx") || mime.includes("gpx")) && kind === "other") kind = "gpx";
          else if ((mime.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(lowerFn)) && kind === "other") kind = "video";
          else if ((mime.startsWith("audio/") || /\.(m4a|mp3|wav|ogg|aac)$/i.test(lowerFn)) && kind === "other") kind = "audio";
          const saved = await saveVaultFile(env, currentUid, { name: fileName, mime, bytes, kind, note, tripId, sid, shareable });
          let parsedGpx = null;
          if (parseGpx && (fileName.toLowerCase().endsWith(".gpx") || mime.includes("gpx"))) {
            try {
              const store = tripId ? await loadStore(env, currentUid) : null;
              const tz = (store && store.trips[tripId] && store.trips[tripId].timezone) || "Asia/Taipei";
              parsedGpx = parseGpxXmlServer(new TextDecoder().decode(bytes), fileName, tz);
            } catch (e) {}
          }
          return cors(json({
            ok: true,
            file: saved.ref,
            url: `${url.origin}/api/v1/files/${saved.ref.id}`,
            ...(parsedGpx ? { gpx: parsedGpx } : {})
          }, 201));
        } catch (err) {
          return cors(json({ error: err && err.message ? err.message : String(err) }, 400));
        }
      }

      // GET & DELETE /api/v1/files/:fid
      const fileItemMatch = url.pathname.match(/^\/api\/v1\/files\/([a-zA-Z0-9_-]+)\/?$/);
      if (fileItemMatch) {
        const fid = fileItemMatch[1];
        if (request.method === "GET") {
          const hit = await readVaultFile(env, currentUid, fid);
          if (!hit) return cors(json({ error: "File not found" }, 404));
          const dl = url.searchParams.get("download") === "1";
          return cors(serveVaultFileResponse(hit.meta, hit.bytes, dl));
        }
        if (request.method === "DELETE") {
          await deleteVaultFile(env, currentUid, fid);
          return cors(json({ ok: true, deleted: true, id: fid }));
        }
      }

      // POST /api/v1/gpx/parse - Server-side GPX track/route/time parser (optionally attaches to tripId)
      if (url.pathname === "/api/v1/gpx/parse" && request.method === "POST") {
        try {
          const ct = (request.headers.get("Content-Type") || "").toLowerCase();
          let xml = "", fileName = "route.gpx", tz = "", tripId = "", apply = false;
          if (ct.includes("xml") || ct.includes("gpx") || ct.includes("text/plain")) {
            xml = await request.text();
            fileName = url.searchParams.get("fileName") || "route.gpx";
            tripId = url.searchParams.get("tripId") || "";
            tz = url.searchParams.get("timezone") || "";
            apply = url.searchParams.get("apply") === "1" || url.searchParams.get("apply") === "true";
          } else {
            const body = await request.json().catch(() => null);
            if (!body || typeof body.xml !== "string") return cors(json({ error: "Missing 'xml' string in request body" }, 400));
            xml = body.xml;
            fileName = String(body.fileName || "route.gpx");
            tripId = String(body.tripId || "");
            tz = String(body.timezone || "");
            apply = Boolean(body.apply);
          }
          const store = tripId ? await loadStore(env, currentUid) : null;
          const activeTrip = store && store.trips[tripId] ? store.trips[tripId] : null;
          const gpx = parseGpxXmlServer(xml, fileName, tz || (activeTrip && activeTrip.timezone) || "Asia/Taipei");
          let createdSegment = null;
          if (apply && activeTrip) {
            createdSegment = buildManualSegment({
              type: "hike",
              name: gpx.trackName || fileName.replace(/\.gpx$/i, ""),
              start: gpx.recordedStart || (!isUndecidedTrip(activeTrip) ? `${activeTrip.start}T${gpx.plannedStartTime || "06:00"}` : ""),
              end: gpx.recordedEnd || "",
              day: isUndecidedTrip(activeTrip) ? 1 : undefined,
              startTime: gpx.plannedStartTime || "06:00",
              note: `${gpx.distanceKm} km · +${gpx.gainM}m / -${gpx.lossM}m${gpx.ep ? ` · EP ${gpx.ep}` : ""}${gpx.epPerHour ? ` (${gpx.epPerHour} EP/h)` : ""}`,
              gpx
            });
            activeTrip.segments = activeTrip.segments || [];
            activeTrip.segments.push(createdSegment);
            activeTrip.segments.sort(segCmp);
            activeTrip.updatedAt = Date.now();
            await saveStore(env, store, currentUid);
          }
          return cors(json({ ok: true, gpx, ...(createdSegment ? { segment: createdSegment } : {}) }));
        } catch (err) {
          return cors(json({ error: err && err.message ? err.message : "Failed to parse GPX" }, 400));
        }
      }

      // POST /api/v1/ingest - Multimodal / PDF / Markdown / DOCX / Screenshot / URL / Menu Ingestion
      if (url.pathname === "/api/v1/ingest" && request.method === "POST") {
        try {
          const ct = (request.headers.get("Content-Type") || "").toLowerCase();
          let params = {};
          if (ct.includes("multipart/form-data")) {
            const fd = await request.formData();
            const f = fd.get("file");
            params = {
              mode: String(fd.get("mode") || "auto"),
              tripId: String(fd.get("tripId") || ""),
              sid: String(fd.get("sid") || ""),
              text: String(fd.get("text") || ""),
              url: String(fd.get("url") || ""),
              recommendedBy: String(fd.get("recommendedBy") || ""),
              saveFile: fd.get("saveFile") !== "false",
              apply: fd.get("apply") === "true" || fd.get("apply") === "1"
            };
            if (f && typeof f !== "string") {
              params.fileName = f.name || "upload";
              params.mime = f.type || "";
              params.bytes = new Uint8Array(await f.arrayBuffer());
            }
          } else {
            const body = await request.json().catch(() => null);
            if (!body || typeof body !== "object") return cors(json({ error: "Invalid JSON body" }, 400));
            params = {
              mode: body.mode || "auto",
              tripId: body.tripId || "",
              sid: body.sid || "",
              text: body.text || "",
              url: body.url || "",
              fileName: body.fileName || body.name || "",
              mime: body.mime || body.mimeType || "",
              recommendedBy: body.recommendedBy || "",
              saveFile: body.saveFile !== false,
              apply: Boolean(body.apply)
            };
            if (body.contentBase64) params.bytes = base64ToUint8(body.contentBase64);
          }
          const result = await dispatchSmartIngest(env, currentUid, params);
          if (!result.ok) return cors(json(result, result.status || 400));
          return cors(json(result));
        } catch (err) {
          return cors(json({ error: err && err.message ? err.message : String(err) }, 400));
        }
      }

      // POST /api/v1/trips/:id/links - Add reference link bookmark to a trip
      const tripLinksMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/links\/?$/);
      if (tripLinksMatch && request.method === "POST") {
        const tripId = tripLinksMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const body = await request.json().catch(() => null);
        const clean = sanitizeLinkRef(body);
        if (!clean) return cors(json({ error: "Valid http(s) 'url' is required" }, 400));
        t.links = sanitizeLinksList([...(t.links || []).filter((x) => x.url !== clean.url), clean]);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, link: clean, links: t.links }, 201));
      }

      // DELETE /api/v1/trips/:id/links/:lid - Remove reference link from a trip
      const tripLinkDelMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/links\/([a-zA-Z0-9_-]+)\/?$/);
      if (tripLinkDelMatch && request.method === "DELETE") {
        const tripId = tripLinkDelMatch[1], lid = tripLinkDelMatch[2];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        t.links = (t.links || []).filter((l) => l.id !== lid);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, deleted: true, id: lid }));
      }

      // POST /api/v1/trips/:id/logs - Add or update field journal / avoid reflection log (text, audio, video)
      const tripLogsMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/logs\/?$/);
      if (tripLogsMatch && request.method === "POST") {
        const tripId = tripLogsMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const body = await request.json().catch(() => null);
        const clean = sanitizeLogEntry(body);
        if (!clean) return cors(json({ error: "Provide 'text' or 'media' attachment" }, 400));
        t.logs = sanitizeLogsList([clean, ...(t.logs || []).filter((x) => x.id !== clean.id)]);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, log: clean, logs: t.logs }, 201));
      }

      // DELETE /api/v1/trips/:id/logs/:lid - Delete a field log entry
      const tripLogDelMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/logs\/([a-zA-Z0-9_-]+)\/?$/);
      if (tripLogDelMatch && request.method === "DELETE") {
        const tripId = tripLogDelMatch[1], lid = tripLogDelMatch[2];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        t.logs = (t.logs || []).filter((l) => l.id !== lid);
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, deleted: true, id: lid }));
      }

      // PUT /api/v1/trips/:id/segments/:sid/menu - Set or update restaurant menu & pre-orders
      const segMenuMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/segments\/([a-zA-Z0-9_-]+)\/menu\/?$/);
      if (segMenuMatch && request.method === "PUT") {
        const tripId = segMenuMatch[1], sid = segMenuMatch[2];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const s = (t.segments || []).find((x) => x.sid === sid);
        if (!s) return cors(json({ error: "Segment not found" }, 404));
        const body = await request.json().catch(() => null);
        if (body === null) {
          delete s.menu;
        } else {
          const cleanMenu = sanitizeMenuPayload(body);
          if (!cleanMenu) return cors(json({ error: "Valid menu payload with 'items' or 'sourceUrl' required" }, 400));
          s.menu = cleanMenu;
        }
        s.source = "manual";
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, menu: s.menu || null }));
      }

      // GET /api/v1/trips/:id/export - Export single trip as Markdown (?format=markdown) or JSON (?format=json)
      const tripExportMatch = url.pathname.match(/^\/api\/v1\/trips\/([a-zA-Z0-9_-]+)\/export\/?$/);
      if (tripExportMatch && request.method === "GET") {
        const tripId = tripExportMatch[1];
        const store = await loadStore(env, currentUid);
        const t = store.trips[tripId];
        if (!t) return cors(json({ error: "Trip not found" }, 404));
        const fmt = (url.searchParams.get("format") || "markdown").toLowerCase();
        if (fmt === "json") return cors(json({ ok: true, trip: { ...t, segments: (t.segments || []).map(repairSegmentMapsCopy) } }));
        const md = tripToMarkdown(t);
        const slug = encodeURIComponent((t.label || t.to || "trip").replace(/[^\w\u4e00-\u9fff-]+/g, "_"));
        return cors(new Response(md, {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Disposition": `attachment; filename*=UTF-8''${slug}.md`
          }
        }));
      }

      return cors(json({ error: "Not found" }, 404));
    }

    const blocked = await authGuard(request, env);
    if (blocked) return cors(blocked);
    const currentUid = (request.session && request.session.uid) || "usr_admin";

    // --- App settings snapshot the front end reads to show connection status.
    // Google, LLM and Resend connect in-app (keys saved to YOUR OWN KV, used only
    // server-side, never returned to the browser in full) or via dashboard
    // secrets, which always win.
    if (url.pathname === "/settings" && request.method === "GET") {
      const gClient = await googleClient(env);
      const gRefresh = env.GOOGLE_REFRESH_TOKEN || (await env.TRIPS.get("g_refresh")) || "";
      const gIcs = (await env.TRIPS.get("g_ics")) || "";
      const llm = await getLLMConfig(env, currentUid);
      const resend = await getResendConfig(env);
      const places = await getGooglePlacesConfig(env);

      let home = "", homeTz = "", units = "";
      if (currentUid !== "usr_admin") {
        try {
          const pRaw = await env.TRIPS.get("user:" + currentUid + ":profile");
          if (pRaw) {
            const p = JSON.parse(pRaw);
            home = p.home || "";
            homeTz = p.homeTz || "";
            units = p.units || "";
          }
        } catch(e) {}
      }
      if (!home) home = (await env.TRIPS.get("home")) || "";
      if (!homeTz) homeTz = (await env.TRIPS.get("home_tz")) || "";
      if (!units) units = (await env.TRIPS.get("units")) || "";

      const agentTokens = await listUserAgentKeys(env, currentUid);
      return cors(json({
        home,
        homeTz,
        units,
        googleClientSet: !!gClient,
        googleClientId: gClient ? gClient.id : null,
        googleConnected: !!(gClient && gRefresh),
        googleSource: env.GOOGLE_REFRESH_TOKEN ? "secret" : (gRefresh ? "in-app" : "none"),
        gcalIcsSet: !!gIcs,
        gcalIcsMask: gIcs ? maskIcs(gIcs) : null,
        gmailEmail: (await env.TRIPS.get("g_email")) || null,
        // LLM Configuration
        llmProvider: llm.provider,
        llmBaseUrl: llm.baseUrl,
        llmModel: llm.model,
        llmFallbackModel: llm.fallbackModel || "",
        llmConfigured: !!llm.apiKey,
        llmSource: llm.source,
        llmByokRequired: Boolean(llm.byokRequired),
        // User & Tenant info
        currentUser: request.session ? { uid: request.session.uid, email: request.session.email, role: request.session.role } : null,
        isTenant: currentUid !== "usr_admin",
        // Backward-compat flag
        anthropicKeySet: !!llm.apiKey,
        // Resend Configuration
        resendConfigured: !!resend.apiKey,
        resendFrom: resend.from,
        resendSource: resend.source,
        // Google Places Configuration
        googlePlacesConfigured: places.configured,
        googlePlacesSource: places.source,
        // AI Agent Key Configuration (multi-token aware)
        agentKeyConfigured: agentTokens.length > 0,
        agentKeyCount: agentTokens.length,
      }));
    }

    // Agent API Multi-Key Management (Singular /settings/agent-key rotates; plural /settings/agent-keys is additive)
    if ((url.pathname === "/settings/agent-keys" || url.pathname === "/settings/agent-key") && request.method === "GET") {
      const keys = await listUserAgentKeys(env, currentUid);
      return noStore(cors(json({
        configured: keys.length > 0,
        count: keys.length,
        keyMask: keys[0] ? keys[0].mask : null,
        keys
      })));
    }
    if ((url.pathname === "/settings/agent-keys" || url.pathname === "/settings/agent-key") && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const isSingularRotate = url.pathname === "/settings/agent-key";
      const prevRevBefore = await env.TRIPS.get("agent_tok_revoked_before:" + currentUid);
      const prevCutoff = Number(prevRevBefore) || 0;
      const existingKeys = isSingularRotate ? [] : await listUserAgentKeys(env, currentUid);
      const rawName = body && body.name ? String(body.name).trim() : "";
      const cleanName = (rawName || `Agent #${existingKeys.length + 1}`).slice(0, 60);
      const newKey = "rr_agent_" + randHex(24);
      const tid = "tok_" + randHex(10);
      const tokenHash = await sha256(newKey);
      const mask = newKey.slice(0, 11) + "..." + newKey.slice(-4);
      // Ensure replacement sits strictly above prevCutoff (and rotateCutoff = now - 1 when rotating)
      // and persist the replacement BEFORE committing revocation so failed writes never cause an outage.
      const now = Math.max(Date.now(), prevCutoff + 2);
      const rotateCutoff = now - 1;
      const meta = { id: tid, uid: currentUid, name: cleanName, mask, createdAt: now, tokenHash };
      const sessPayload = {
        tid,
        uid: currentUid,
        email: (request.session && request.session.email) || "",
        role: (request.session && request.session.role) || "user",
        name: cleanName,
        createdAt: now
      };
      await Promise.all([
        env.TRIPS.put("agent_tok_hash:" + tokenHash, JSON.stringify(sessPayload)),
        env.TRIPS.put("user_agent_tok:" + currentUid + ":" + tid, JSON.stringify(meta))
      ]);
      if (isSingularRotate) {
        const latestRevBefore = Number(await env.TRIPS.get("agent_tok_revoked_before:" + currentUid)) || 0;
        if (latestRevBefore >= now) {
          await env.TRIPS.put("agent_tok_hash:" + tokenHash, JSON.stringify({ tid, uid: currentUid, revoked: true, createdAt: now })).catch(() => {});
          await env.TRIPS.delete("user_agent_tok:" + currentUid + ":" + tid).catch(() => {});
          return noStore(cors(json({ error: "Concurrent key revocation occurred; please retry" }, 409)));
        }
        const effectiveCutoff = Math.max(latestRevBefore, rotateCutoff);
        await env.TRIPS.put("agent_tok_revoked_before:" + currentUid, String(effectiveCutoff));
        await revokeLegacyAgentKeys(env, currentUid).catch(() => {
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(revokeLegacyAgentKeys(env, currentUid).catch(() => {}));
          }
        });
        const bgCleanup = cleanupRevokedUserAgentKeys(env, currentUid, effectiveCutoff, tid, 15).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(bgCleanup);
      }
      return noStore(cors(json({ ok: true, key: newKey, token: { id: tid, name: cleanName, mask, createdAt: now } }, 201)));
    }
    const agentKeyItemMatch = url.pathname.match(/^\/settings\/agent-keys\/([a-zA-Z0-9_-]+)\/?$/);
    if (agentKeyItemMatch && request.method === "PUT") {
      const tid = agentKeyItemMatch[1];
      const body = await request.json().catch(() => ({}));
      const cleanName = String(body && body.name ? body.name : "").trim().slice(0, 60);
      if (!cleanName) return noStore(cors(json({ error: "Token name cannot be empty" }, 400)));
      const [rawMeta, revBefore] = await Promise.all([
        env.TRIPS.get("user_agent_tok:" + currentUid + ":" + tid),
        env.TRIPS.get("agent_tok_revoked_before:" + currentUid)
      ]);
      if (!rawMeta) return noStore(cors(json({ error: "Token not found" }, 404)));
      const meta = JSON.parse(rawMeta);
      if (revBefore && (meta.createdAt || 0) <= Number(revBefore)) {
        return noStore(cors(json({ error: "Token not found" }, 404)));
      }
      meta.name = cleanName;
      await env.TRIPS.put("user_agent_tok:" + currentUid + ":" + tid, JSON.stringify(meta));
      if (meta.tokenHash) {
        const hashRaw = await env.TRIPS.get("agent_tok_hash:" + meta.tokenHash);
        if (hashRaw) {
          try {
            const hp = JSON.parse(hashRaw);
            hp.name = cleanName;
            await env.TRIPS.put("agent_tok_hash:" + meta.tokenHash, JSON.stringify(hp));
          } catch (e) {}
        }
      }
      return noStore(cors(json({ ok: true, token: { id: meta.id, name: meta.name, mask: meta.mask, createdAt: meta.createdAt } })));
    }
    if (agentKeyItemMatch && request.method === "DELETE") {
      const tid = agentKeyItemMatch[1];
      if (tid === "legacy") {
        await revokeLegacyAgentKeys(env, currentUid);
        return noStore(cors(json({ ok: true, deletedId: tid })));
      }
      const rawMeta = await env.TRIPS.get("user_agent_tok:" + currentUid + ":" + tid);
      if (!rawMeta) return noStore(cors(json({ error: "Token not found" }, 404)));
      const meta = JSON.parse(rawMeta);
      // Persist durable revocation markers BEFORE deleting the user index pointer;
      // keep the revoked hash tombstone intact so agentAuthGuard never falls through
      // to legacy token lookups after cleanup.
      await Promise.all([
        env.TRIPS.put("agent_tok_revoked:" + tid, String(Date.now())),
        ...(meta.tokenHash ? [env.TRIPS.put("agent_tok_hash:" + meta.tokenHash, JSON.stringify({ tid, uid: currentUid, revoked: true, createdAt: meta.createdAt || 0 }))] : []),
      ]);
      await env.TRIPS.delete("user_agent_tok:" + currentUid + ":" + tid);
      return noStore(cors(json({ ok: true, deletedId: tid })));
    }
    if ((url.pathname === "/settings/agent-keys" || url.pathname === "/settings/agent-key") && request.method === "DELETE") {
      // Bounded O(1) bulk revocation via per-user cutoff timestamp; KV auth immediately rejects
      // all keys with createdAt <= cutoff regardless of total token count, then cleans up async.
      const prevRevBefore = await env.TRIPS.get("agent_tok_revoked_before:" + currentUid);
      const cutoff = Math.max(Date.now(), (Number(prevRevBefore) || 0) + 1);
      await env.TRIPS.put("agent_tok_revoked_before:" + currentUid, String(cutoff));
      await revokeLegacyAgentKeys(env, currentUid);
      const bgCleanup = cleanupRevokedUserAgentKeys(env, currentUid, cutoff, "", 15).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(bgCleanup);
      return noStore(cors(json({ ok: true, cleared: true })));
    }


    // --- In-app Google connection (self-host friendly).
    // Paste an OAuth client id/secret in Settings, click Connect, approve the
    // consent screen; the refresh token lands in YOUR OWN KV and never leaves
    // the worker. Dashboard secrets (GOOGLE_*), if present, always win.
    if (url.pathname === "/settings/google" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Google connection is restricted to administrator" }, 403));
      const body = await request.json().catch(() => ({}));
      // strip ALL whitespace: Google shows these wrapped over several lines, so copies pick up breaks
      const id = ((body && body.clientId) || "").replace(/\s+/g, "");
      const secret = ((body && body.clientSecret) || "").replace(/\s+/g, "");
      if (!id && !secret) {                                    // disconnect
        await env.TRIPS.delete("g_client");
        await env.TRIPS.delete("g_refresh");
        return cors(json({ ok: true }));
      }
      if (!id || !secret) return cors(json({ error: "Client ID and client secret are both needed." }, 400));
      if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id))
        return cors(json({ error: "That client ID doesn't look right - it should be digits, a dash, letters, ending in .apps.googleusercontent.com (copy it from the Clients page or the JSON's client_id field, not the filename)." }, 400));
      if (!/^GOCSPX-/.test(secret))
        return cors(json({ error: "The client secret starts with GOCSPX- (find it on the client's page or the JSON's client_secret field)." }, 400));
      await env.TRIPS.put("g_client", JSON.stringify({ id, secret }));
      return cors(json({ ok: true }));
    }

    // Universal LLM Configuration (OpenAI compatible Base URL, Gemini, Groq, DeepSeek, Anthropic)
    if (url.pathname === "/settings/llm" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const provider = ((body && body.provider) || "openai").trim().toLowerCase();
      const baseUrl = ((body && body.baseUrl) || "").trim();
      const apiKey = ((body && body.apiKey) || "").replace(/\s+/g, "");
      const model = ((body && body.model) || "").trim();
      const fallbackModel = ((body && body.fallbackModel) || "").trim();

      if (!apiKey && !baseUrl && !model && !fallbackModel) {
        // Clear custom configuration
        if (currentUid === "usr_admin") {
          await env.TRIPS.delete("llm_config");
          await env.TRIPS.delete("user:usr_admin:llm_config");
          await env.TRIPS.delete("anthropic_key");
          delete env._llmConfig;
        } else {
          await env.TRIPS.delete("user:" + currentUid + ":llm_config");
        }
        return cors(json({ ok: true, cleared: true }));
      }

      // If user is setting a new key or updating config
      const existing = await getLLMConfig(env, currentUid);
      const newConfig = {
        provider: provider || existing.provider || "openai",
        baseUrl: baseUrl !== undefined ? baseUrl : existing.baseUrl,
        apiKey: apiKey || existing.apiKey || "",
        model: model || existing.model || "",
        fallbackModel: fallbackModel !== undefined ? fallbackModel : (existing.fallbackModel || (provider === "groq" ? "openai/gpt-oss-120b" : ""))
      };

      if (!newConfig.apiKey) {
        return cors(json({ error: "API 金鑰為必填欄位 / API key is required" }, 400));
      }

      if (currentUid === "usr_admin") {
        await env.TRIPS.put("llm_config", JSON.stringify(newConfig));
        await env.TRIPS.put("user:usr_admin:llm_config", JSON.stringify(newConfig));
        delete env._llmConfig;
      } else {
        await env.TRIPS.put("user:" + currentUid + ":llm_config", JSON.stringify(newConfig));
      }
      return cors(json({ ok: true }));
    }

    // Fetch live model list from LLM Provider (OpenAI, Groq, DeepSeek, Gemini, Anthropic, Custom)
    if (url.pathname === "/settings/llm/models" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      let provider = ((body && body.provider) || "").trim().toLowerCase();
      let baseUrl = ((body && body.baseUrl) || "").trim();
      let apiKey = ((body && body.apiKey) || "").replace(/\s+/g, "");

      const saved = await getLLMConfig(env, currentUid);
      if (!provider) provider = saved.provider || "openai";
      if (!baseUrl && provider !== "anthropic") baseUrl = saved.baseUrl;
      if (!apiKey) apiKey = saved.apiKey;

      if (!apiKey) {
        return cors(json({ error: "尚未提供或設定 API 金鑰，請先輸入 API Key 後再點擊取得模型清單。" }, 400));
      }

      try {
        let models = [];
        if (provider === "anthropic") {
          const res = await fetch("https://api.anthropic.com/v1/models", {
            headers: {
              "x-api-key": apiKey,
              "anthropic-version": "2023-06-01"
            }
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            return cors(json({ error: `Anthropic API 錯誤 (${res.status}): ${errText.slice(0, 150)}` }, res.status));
          }
          const data = await res.json();
          models = (data.data || []).map((m) => m.id);
        } else {
          let endpoint = (baseUrl || "").replace(/\/+$/, "");
          if (!endpoint) {
            if (provider === "gemini") endpoint = "https://generativelanguage.googleapis.com/v1beta/openai";
            else if (provider === "groq") endpoint = "https://api.groq.com/openai/v1";
            else if (provider === "deepseek") endpoint = "https://api.deepseek.com/v1";
            else endpoint = "https://api.openai.com/v1";
          }
          const res = await fetch(`${endpoint}/models`, {
            headers: {
              "Authorization": `Bearer ${apiKey}`,
              "Content-Type": "application/json"
            }
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            return cors(json({ error: `模型查詢失敗 (${res.status}): ${errText.slice(0, 150)}` }, res.status));
          }
          const data = await res.json();
          const list = data.data || [];
          models = list.map((m) => m.id || m.name).filter(Boolean);
        }

        models.sort();
        return cors(json({ ok: true, provider, models }));
      } catch (err) {
        return cors(json({ error: "連線至模型提供者失敗: " + err.message }, 500));
      }
    }

    // Save general user preferences (home base, home timezone, units)
    if (url.pathname === "/settings/profile" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (currentUid === "usr_admin") {
        if (body.home !== undefined) await env.TRIPS.put("home", String(body.home).toUpperCase());
        if (body.homeTz !== undefined) await env.TRIPS.put("home_tz", String(body.homeTz));
        if (body.units !== undefined) await env.TRIPS.put("units", String(body.units));
      } else {
        let p = {};
        try {
          const pRaw = await env.TRIPS.get("user:" + currentUid + ":profile");
          if (pRaw) p = JSON.parse(pRaw);
        } catch(e) {}
        if (body.home !== undefined) p.home = String(body.home).toUpperCase();
        if (body.homeTz !== undefined) p.homeTz = String(body.homeTz);
        if (body.units !== undefined) p.units = String(body.units);
        await env.TRIPS.put("user:" + currentUid + ":profile", JSON.stringify(p));
      }
      return cors(json({ ok: true }));
    }

    // Legacy Anthropic key endpoint (backward compatible)
    if (url.pathname === "/settings/anthropickey" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const key = ((body && body.key) || "").replace(/\s+/g, "");
      if (key === "") {
        await env.TRIPS.delete("anthropic_key");
        await env.TRIPS.delete("llm_config");
        delete env._llmConfig;
        return cors(json({ ok: true }));
      }
      if (!/^sk-ant-/.test(key)) return cors(json({ error: "An Anthropic API key starts with sk-ant- (console.anthropic.com -> API Keys)." }, 400));
      await env.TRIPS.put("anthropic_key", key);
      await env.TRIPS.put("llm_config", JSON.stringify({ provider: "anthropic", baseUrl: "", apiKey: key, model: "claude-haiku-4-5" }));
      delete env._llmConfig;
      return cors(json({ ok: true }));
    }

    // In-App AI Travel Assistant (Copilot Chat Gateway)
    if (url.pathname === "/ai/chat" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const rawMessages = Array.isArray(body && body.messages) ? body.messages : [];
      const currentTripId = ((body && body.currentTripId) || "").trim();
      const result = await dispatchAiChat(env, rawMessages, currentTripId, currentUid);
      if (!result.ok) return cors(json(result, result.status || 400));
      return cors(json(result));
    }

    // In-App Multimodal / PDF / Markdown / Screenshot / URL / Menu Ingestion
    if (url.pathname === "/ai/ingest" && request.method === "POST") {
      try {
        const ct = (request.headers.get("Content-Type") || "").toLowerCase();
        let params = {};
        if (ct.includes("multipart/form-data")) {
          const fd = await request.formData();
          const f = fd.get("file");
          params = {
            mode: String(fd.get("mode") || "auto"),
            tripId: String(fd.get("tripId") || ""),
            sid: String(fd.get("sid") || ""),
            text: String(fd.get("text") || ""),
            url: String(fd.get("url") || ""),
            recommendedBy: String(fd.get("recommendedBy") || ""),
            saveFile: fd.get("saveFile") !== "false",
            apply: fd.get("apply") === "true" || fd.get("apply") === "1"
          };
          if (f && typeof f !== "string") {
            params.fileName = f.name || "upload";
            params.mime = f.type || "";
            params.bytes = new Uint8Array(await f.arrayBuffer());
          }
        } else {
          const body = await request.json().catch(() => null);
          if (!body || typeof body !== "object") return cors(json({ error: "Invalid JSON body" }, 400));
          params = {
            mode: body.mode || "auto",
            tripId: body.tripId || "",
            sid: body.sid || "",
            text: body.text || "",
            url: body.url || "",
            fileName: body.fileName || body.name || "",
            mime: body.mime || body.mimeType || "",
            recommendedBy: body.recommendedBy || "",
            saveFile: body.saveFile !== false,
            apply: Boolean(body.apply)
          };
          if (body.contentBase64) params.bytes = base64ToUint8(body.contentBase64);
        }
        const result = await dispatchSmartIngest(env, currentUid, params);
        if (!result.ok) return cors(json(result, result.status || 400));
        return cors(json(result));
      } catch (err) {
        return cors(json({ error: err && err.message ? err.message : String(err) }, 400));
      }
    }

    // In-App KV File Vault (/files, /files/:fid)
    if (url.pathname === "/files" && request.method === "GET") {
      const tripId = (url.searchParams.get("tripId") || "").trim();
      const files = await listVaultFiles(env, currentUid, tripId);
      return cors(json({ ok: true, files }));
    }
    if (url.pathname === "/files" && request.method === "POST") {
      try {
        const ct = (request.headers.get("Content-Type") || "").toLowerCase();
        let fileName = "", mime = "", bytes = null, kind = "other", note = "", tripId = "", sid = "", shareable = undefined;
        if (ct.includes("multipart/form-data")) {
          const fd = await request.formData();
          const f = fd.get("file");
          if (!f || typeof f === "string") return cors(json({ error: "Missing file" }, 400));
          fileName = f.name || "upload.bin";
          mime = f.type || "application/octet-stream";
          bytes = new Uint8Array(await f.arrayBuffer());
          kind = String(fd.get("kind") || "other");
          note = String(fd.get("note") || "");
          tripId = String(fd.get("tripId") || "");
          sid = String(fd.get("sid") || "");
          if (fd.get("shareable") !== null) shareable = fd.get("shareable") === "true";
        } else {
          const body = await request.json().catch(() => null);
          if (!body || typeof body !== "object") return cors(json({ error: "Invalid JSON body" }, 400));
          fileName = String(body.name || "file.txt");
          mime = String(body.mime || "text/plain");
          if (body.contentBase64) bytes = base64ToUint8(body.contentBase64);
          else if (typeof body.text === "string") bytes = new TextEncoder().encode(body.text);
          else return cors(json({ error: "Missing contentBase64 or text" }, 400));
          kind = String(body.kind || "other");
          note = String(body.note || "");
          tripId = String(body.tripId || "");
          sid = String(body.sid || "");
          if (body.shareable !== undefined) shareable = Boolean(body.shareable);
        }
        const lowerAppFn = fileName.toLowerCase();
        if ((lowerAppFn.endsWith(".gpx") || mime.includes("gpx")) && kind === "other") kind = "gpx";
        else if ((mime.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(lowerAppFn)) && kind === "other") kind = "video";
        else if ((mime.startsWith("audio/") || /\.(m4a|mp3|wav|ogg|aac)$/i.test(lowerAppFn)) && kind === "other") kind = "audio";
        const saved = await saveVaultFile(env, currentUid, { name: fileName, mime, bytes, kind, note, tripId, sid, shareable });
        return cors(json({ ok: true, file: saved.ref }, 201));
      } catch (err) {
        return cors(json({ error: err && err.message ? err.message : String(err) }, 400));
      }
    }
    const appFileMatch = url.pathname.match(/^\/files\/([a-zA-Z0-9_-]+)\/?$/);
    if (appFileMatch) {
      const fid = appFileMatch[1];
      if (request.method === "GET") {
        const hit = await readVaultFile(env, currentUid, fid);
        if (!hit) return cors(json({ error: "File not found" }, 404));
        return cors(serveVaultFileResponse(hit.meta, hit.bytes, url.searchParams.get("download") === "1"));
      }
      if (request.method === "DELETE") {
        await deleteVaultFile(env, currentUid, fid);
        return cors(json({ ok: true, deleted: true, id: fid }));
      }
    }

    // Export single trip as Markdown (/trips/:id/export)
    const appTripExpMatch = url.pathname.match(/^\/trips\/([a-zA-Z0-9_-]+)\/export\/?$/);
    if (appTripExpMatch && request.method === "GET") {
      const tripId = appTripExpMatch[1];
      const store = await loadStore(env, currentUid);
      const t = store.trips[tripId];
      if (!t) return cors(json({ error: "Trip not found" }, 404));
      const md = tripToMarkdown(t);
      const slug = encodeURIComponent((t.label || t.to || "trip").replace(/[^\w\u4e00-\u9fff-]+/g, "_"));
      return cors(new Response(md, {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename*=UTF-8''${slug}.md`
        }
      }));
    }

    // Field logs (/trips/:id/logs and /trips/:id/logs/:lid)
    const appTripLogsMatch = url.pathname.match(/^\/trips\/([a-zA-Z0-9_-]+)\/logs\/?$/);
    if (appTripLogsMatch && request.method === "POST") {
      const tripId = appTripLogsMatch[1];
      const store = await loadStore(env, currentUid);
      const t = store.trips[tripId];
      if (!t) return cors(json({ error: "Trip not found" }, 404));
      const body = await request.json().catch(() => null);
      const clean = sanitizeLogEntry(body);
      if (!clean) return cors(json({ error: "Provide 'text' or 'media' attachment" }, 400));
      t.logs = sanitizeLogsList([clean, ...(t.logs || []).filter((x) => x.id !== clean.id)]);
      t.updatedAt = Date.now();
      await saveStore(env, store, currentUid);
      return cors(json({ ok: true, log: clean, logs: t.logs }, 201));
    }
    const appTripLogDelMatch = url.pathname.match(/^\/trips\/([a-zA-Z0-9_-]+)\/logs\/([a-zA-Z0-9_-]+)\/?$/);
    if (appTripLogDelMatch && request.method === "DELETE") {
      const tripId = appTripLogDelMatch[1], lid = appTripLogDelMatch[2];
      const store = await loadStore(env, currentUid);
      const t = store.trips[tripId];
      if (!t) return cors(json({ error: "Trip not found" }, 404));
      t.logs = (t.logs || []).filter((l) => l.id !== lid);
      t.updatedAt = Date.now();
      await saveStore(env, store, currentUid);
      return cors(json({ ok: true, deleted: true, id: lid }));
    }

    // Resend Email Delivery Settings
    if (url.pathname === "/settings/resend" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Resend configuration is restricted to administrator" }, 403));
      const body = await request.json().catch(() => ({}));
      const apiKey = ((body && body.apiKey) || "").replace(/\s+/g, "");
      const from = ((body && body.from) || "").trim();

      if (apiKey === "") {
        await env.TRIPS.delete("resend_config");
        await env.TRIPS.delete("resend_key");
        delete env._resendConfig;
        return cors(json({ ok: true, cleared: true }));
      }

      if (!apiKey.startsWith("re_")) {
        return cors(json({ error: "Resend API Key 通常以 re_ 開頭，請至 resend.com/api-keys 取得 / Resend API key usually starts with re_" }, 400));
      }

      const resendData = { apiKey, from: from || "888travel <onboarding@resend.dev>" };
      await env.TRIPS.put("resend_config", JSON.stringify(resendData));
      delete env._resendConfig;
      return cors(json({ ok: true }));
    }

    // Test Resend Email Sending
    if (url.pathname === "/settings/resend/test" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Resend test is restricted to administrator" }, 403));
      const body = await request.json().catch(() => ({}));
      const storedEmail = await env.TRIPS.get("auth_email");
      const targetEmail = ((body && body.to) || storedEmail || "").trim();
      if (!targetEmail) return cors(json({ error: "請指定接收測試信的信箱 / Target email required" }, 400));

      try {
        const res = await sendEmailViaResend(env, {
          to: targetEmail,
          subject: "【888漫步旅遊 / 888travel】Resend 郵件寄送測試成功！",
          text: `恭喜！您的 888漫步旅遊 (888travel) Resend 郵件服務已成功連線！\n發送時間：${new Date().toLocaleString()}`,
          html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang TC',sans-serif;max-width:480px;margin:0 auto;background:#ECE7DC;padding:32px 20px;border-radius:16px;">
            <div style="background:#FFF;border-radius:12px;padding:28px 24px;text-align:center;">
              <h3 style="color:#1B8A57;margin:0 0 12px;">✓ Resend 郵件寄送測試成功</h3>
              <p style="color:#756D5E;font-size:14px;line-height:1.6;margin:0 0 16px;">恭喜！您的 888漫步旅遊 (888travel) 郵件發送服務已正常啟用，後續可用於 OTP 驗證碼登入及行程通知。</p>
              <div style="font-size:12px;color:#A39A89;">測試時間：${new Date().toISOString()}</div>
            </div>
          </div>`
        });
        return cors(json({ ok: true, id: res.id, to: targetEmail }));
      } catch (err) {
        return cors(json({ ok: false, error: err.message || String(err) }, 500));
      }
    }

    // Google Places API Settings (In-app key configuration)
    if (url.pathname === "/settings/places" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Google Places configuration is restricted to administrator" }, 403));
      const body = await request.json().catch(() => ({}));
      const apiKey = ((body && body.apiKey) || "").replace(/\s+/g, "");
      if (apiKey === "") {
        await env.TRIPS.delete("google_places_key");
        delete env._placesConfig;
        return cors(json({ ok: true, cleared: true }));
      }
      await env.TRIPS.put("google_places_key", apiKey);
      delete env._placesConfig;
      return cors(json({ ok: true }));
    }

    // Google Places API Test Connection
    if (url.pathname === "/settings/places/test" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Google Places test is restricted to administrator" }, 403));
      const places = await getGooglePlacesConfig(env);
      if (!places.apiKey) {
        return cors(json({ ok: false, error: "尚未設定 Google Places API Key / Google Places API Key not configured" }, 400));
      }
      const body = await request.json().catch(() => ({}));
      const query = ((body && body.query) || "Tokyo Tower").trim();
      try {
        const res = await fetch(`https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(query)}&key=${places.apiKey}&language=zh-TW`);
        const data = await res.json();
        if (data.status === "REQUEST_DENIED") {
          return cors(json({ ok: false, error: `Google Places 授權失敗: ${data.error_message || "API Key 權限被拒絕，請確認已在 Google Cloud 啟用 Places API"}` }, 403));
        }
        if (data.status !== "OK" && data.status !== "ZERO_RESULTS") {
          return cors(json({ ok: false, error: `Google Places 錯誤 (${data.status}): ${data.error_message || ""}` }, 400));
        }
        const sample = (data.results || [])[0];
        return cors(json({
          ok: true,
          count: (data.results || []).length,
          sample: sample ? { name: sample.name, address: sample.formatted_address, rating: sample.rating } : null
        }));
      } catch (err) {
        return cors(json({ ok: false, error: "連線至 Google Places 失敗: " + (err.message || String(err)) }, 500));
      }
    }

    // Google Places Search (Find restaurants, attractions, addresses, ratings, and open status)
    if (url.pathname === "/places/search" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const query = ((body && body.query) || "").trim();
      const lang = ((body && body.language) || "zh-TW").trim();
      const result = await searchGooglePlaces(env, query, lang);
      if (!result.ok) return cors(json(result, result.status || 400));
      return cors(json(result));
    }

    // Google Places Details
    if (url.pathname === "/places/details" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const placeId = ((body && body.placeId) || "").trim();
      const lang = ((body && body.language) || "zh-TW").trim();
      const result = await getGooglePlaceDetails(env, placeId, lang);
      if (!result.ok) return cors(json(result, result.status || 400));
      return cors(json(result));
    }
    // Live Taiwan Tourism Administration Open Data (Attractions, Activities, Trails, Photos)
    if (url.pathname === "/taiwan/travel" && request.method === "GET") {
      const result = await taiwanTourismSearch({
        type: url.searchParams.get("type") || "Attraction",
        q: url.searchParams.get("q") || "",
        sort: url.searchParams.get("sort") || "id",
        dir: url.searchParams.get("dir") || "descending",
        page: url.searchParams.get("page") || "1"
      });
      return cors(json(result, result.ok ? 200 : 502));
    }
    if (url.pathname === "/taiwan/travel/detail" && request.method === "GET") {
      const id = (url.searchParams.get("id") || "").trim();
      const result = await taiwanTourismDetail(id);
      return cors(json(result, result.ok ? 200 : (result.status || 400)));
    }
    if (url.pathname === "/taiwan/photo" && request.method === "GET") {
      const q = (url.searchParams.get("q") || "").trim();
      const result = await taiwanMediaPhotos(q);
      return cors(json(result, result.ok ? 200 : 400));
    }
    // What can the Google connection actually see? Split by stage, so "no travel
    // info appeared" points at the exact culprit.
    if (url.pathname === "/google/test" && request.method === "GET") {
      if (currentUid !== "usr_admin") return noStore(cors(json({ ok: false, error: "Google connection is restricted to administrator" }, 403)));
      const token = await googleToken(env);
      if (!token) return noStore(cors(json({ ok: false, error: "Not connected - no refresh token yet." })));
      const out = { ok: true, anthropicKeySet: !!(await anthropicKey(env)) };
      const calId = env.GOOGLE_CALENDAR_ID || "primary";
      try {
        const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events?singleEvents=true&maxResults=250&timeMin=${encodeURIComponent(new Date().toISOString())}&timeMax=${encodeURIComponent(new Date(Date.now() + 400 * 864e5).toISOString())}`,
          { headers: { Authorization: `Bearer ${token}` } });
        const d = await r.json().catch(() => ({}));
        out.calendar = r.ok
          ? { ok: true, upcoming: (d.items || []).length,
              sample: (d.items || []).filter((ev) => !(ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.travelSyncTrip))
                .slice(0, 4).map((ev) => (ev.summary || "?") + " (" + ((ev.start && (ev.start.date || ev.start.dateTime)) || "").slice(0, 10) + ")") }
          : { ok: false, error: (d.error && d.error.message) || ("HTTP " + r.status) };
      } catch (e) { out.calendar = { ok: false, error: "unreachable" }; }
      try {
        const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(await gmailQuery(env, token))}`, { headers: { Authorization: `Bearer ${token}` } });
        const d = await r.json().catch(() => ({}));
        out.gmail = r.ok ? { ok: true, matches: d.resultSizeEstimate || 0 } : { ok: false, error: (d.error && d.error.message) || ("HTTP " + r.status) };
      } catch (e) { out.gmail = { ok: false, error: "unreachable" }; }
      const store = await loadStore(env);
      out.trips = Object.values(store.trips).filter((t) => t.start && t.end).length;
      out.seenEmails = Object.keys(store.seenEmails || {}).length;
      out.unfiled = (store.unfiled || []).slice(-5);
      return noStore(cors(json(out)));
    }
    // Forget which emails were already scanned (e.g. after adding the
    // ANTHROPIC_API_KEY). Deliberately does NOT kick a sync: the app follows up
    // with its own /sync passes, and a background run here would race the first
    // of those (two runSyncs on the same store = double Claude spend).
    if (url.pathname === "/gmail/rescan" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Gmail rescan is restricted to administrator" }, 403));
      const store = await loadStore(env);
      store.seenEmails = {};
      store.seenResetAt = Math.max(Date.now(), (store.seenResetAt || 0) + 1);
      await saveStore(env, store);
      return cors(json({ ok: true }));
    }
    // Step-by-step trace of the newest forwarded (+trip) or matching email.
    // Answers "where exactly does my email die" in one call, without marking
    // anything as seen.
    if (url.pathname === "/gmail/trace" && request.method === "GET") {
      if (currentUid !== "usr_admin") return noStore(cors(json({ ok: false, error: "Gmail trace is restricted to administrator" }, 403)));
      const token = await googleToken(env);
      if (!token) return noStore(cors(json({ ok: false, error: "Google not connected." })));
      const out = { ok: true };
      try {
        const em = (await env.TRIPS.get("g_email")) || "";
        const plus = em.includes("@") ? em.replace("@", "+trip@") : "";
        out.plusAddress = plus || null;
        let q = plus ? "to:" + plus : "";
        let list = { messages: [] };
        if (q) {
          const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(q)}`, { headers: { Authorization: `Bearer ${token}` } });
          list = await r.json().catch(() => ({}));
          out.plusMatches = list.resultSizeEstimate || 0;
        }
        if (!(list.messages || []).length) {
          out.fallbackQueryUsed = true;
          const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(await gmailQuery(env, token))}`, { headers: { Authorization: `Bearer ${token}` } });
          list = await r.json().catch(() => ({}));
        }
        const m = (list.messages || [])[0];
        if (!m) { out.step = "search"; out.result = "No matching email found at all - the search sees nothing."; return noStore(cors(json(out))); }
        out.messageId = m.id;
        const store = await loadStore(env);
        out.alreadySeen = !!((store.seenEmails || {})[m.id]);
        const gm = await gmailMessage(token, m.id);
        const text = gm.text;
        out.textLength = text.length;
        if (!text) { out.step = "extract"; out.result = "Found the email but could not read any text from it."; return noStore(cors(json(out))); }
        const segs = await extractSegments(env, text, gm.plus);
        if (segs === undefined) { out.step = "parse"; out.result = "Could not reach the Anthropic API (key missing or API down)."; return noStore(cors(json(out))); }
        const seg = segs.find((s) => s.start) || (gm.plus && segs[0]) || null;
        if (!seg) { out.step = "parse"; out.result = "The model judged this email is not a real booking."; return noStore(cors(json(out))); }
        out.parsed = { type: seg.type, name: seg.name, start: seg.start, end: seg.end, note: seg.note };
        if (segs.length > 1) out.parsedCount = segs.length;
        out.step = "done";
        if (!seg.start) {
          const byCity = await findTripByCity(store, seg.city || seg.name);
          out.result = byCity
            ? "No dates in this email - sync will file it into your \"" + (byCity.label || byCity.to) + "\" trip by destination."
            : "No dates in this email and no trip matches \"" + (seg.city || seg.name) + "\" - add that trip and re-scan.";
          return noStore(cors(json(out)));
        }
        const trip = await findTripForSeg(store, seg, seg.city || "");
        out.result = (trip
          ? "Would file into trip: " + (trip.label || trip.to) + ". If it isn't there, hit Re-scan inbox (it may be marked seen from before a fix)."
          : (seg.type === "hotel" && seg.end && seg.end > seg.start
            ? "No trip covers these dates - the next sync will CREATE a \"" + (seg.city || seg.name) + "\" trip for this stay."
            : (seg.type === "flight" && segs.filter((s) => s.type === "flight" && s.start).length >= 2
              ? "No trip covers these dates - the next sync will CREATE a trip spanning these flights."
              : "Parsed fine but NO trip covers " + seg.start + " - create or widen a trip around that date.")))
          + (segs.length > 1 ? " (this email holds " + segs.length + " plans - all are imported on sync)" : "");
        return noStore(cors(json(out)));
      } catch (e) { out.ok = false; out.error = String((e && e.message) || e); return noStore(cors(json(out))); }
    }
    // One-time broom: drop every auto-imported plan (calendar/gmail) from every
    // trip and forget scanned emails, then re-import fresh through the current
    // relevance filter. Manual plans are untouched - house rule.
    if (url.pathname === "/plans/reset" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Plans reset is restricted to administrator" }, 403));
      // destructive: keep an automatic copy first, restorable from Settings
      const cur = await env.TRIPS.get("store");
      if (cur) await env.TRIPS.put("backup:pre", JSON.stringify({ at: Date.now(), raw: cur }));
      const store = await loadStore(env);
      let removed = 0;
      for (const t of Object.values(store.trips)) {
        const before = (t.segments || []).length;
        t.segments = (t.segments || []).filter((s) => !s.source || s.source === "manual");
        removed += before - t.segments.length;
      }
      store.seenEmails = {};
      const resetTs = Math.max(Date.now(), (store.seenResetAt || 0) + 1, (store.plansResetAt || 0) + 1);
      store.seenResetAt = resetTs;
      store.plansResetAt = resetTs;
      await saveStore(env, store);
      // No background sync kick here either - the app runs the re-import passes
      // itself right after this call and reports progress on screen.
      return cors(json({ ok: true, removed }));
    }
    // The easy calendar link: the "Secret address in iCal format" from normal
    // Google Calendar settings. No Google Cloud project, no OAuth, no consent
    // screen - the worker just reads that private feed on every sync.
    if (url.pathname === "/settings/gcalics" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const ics = ((body && body.url) || "").replace(/\s+/g, ""); // long URLs pick up line breaks when copied on mobile
      if (ics === "") { await env.TRIPS.delete("g_ics"); return cors(json({ ok: true })); }
      if (!/^https:\/\//.test(ics)) return cors(json({ error: "That doesn't look like a link - it should start with https://" }, 400));
      if (/\/public\/(basic|full)\.ics/.test(ics)) return cors(json({ error: "That's the PUBLIC address - copy the \"Secret address in iCal format\" instead (same page, a little further down)." }, 400));
      await env.TRIPS.put("g_ics", ics);
      return cors(json({ ok: true }));
    }
    // "Test link" in Settings: what does the worker actually see in the feed,
    // and does any of it land inside a trip? Answers "why didn't my hotel
    // show up" without dashboard access.
    if (url.pathname === "/gcal/test" && request.method === "GET") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Calendar test is restricted to administrator" }, 403));
      const icsUrl = (await env.TRIPS.get("g_ics")) || "";
      if (!icsUrl) return noStore(cors(json({ ok: false, error: "No calendar linked yet." })));
      let res;
      try { res = await fetch(icsUrl); } catch (e) { return noStore(cors(json({ ok: false, error: "Could not reach that address." }))); }
      if (!res.ok) return noStore(cors(json({ ok: false, error: "Google said " + res.status + " for " + maskIcs(icsUrl) + " - re-copy the Secret address (a reset invalidates old links)." })));
      const text = await res.text();
      const events = parseICS(text);
      const calName = ((text.match(/^X-WR-CALNAME[^:]*:(.*)$/m) || [])[1] || "").trim();
      const store = await loadStore(env);
      const trips = Object.values(store.trips).filter((t) => t.start && t.end);
      const inTrip = events.filter((ev) => ev.start && !/^Trip: /.test(ev.summary || "")
        && trips.some((t) => ev.start <= t.end && (ev.end || ev.start) >= t.start));
      return noStore(cors(json({
        ok: true, events: events.length, trips: trips.length, matching: inTrip.length, calName,
        sample: inTrip.slice(0, 5).map((ev) => (ev.summary || "Event") + " (" + ev.start + ")"),
      })));
    }

    // Your app reads the consolidated, segment-enriched trips from here.
    if (url.pathname === "/trips" && request.method === "GET") {
      const store = await loadStore(env, currentUid);
      const out = Object.values(store.trips).sort(cmpTripsByDate).map((t) => ({
        ...t,
        segments: (t.segments || []).map(repairSegmentMapsCopy)
      }));
      return cors(json(out));
    }
    // Your app creates OR updates a trip here. Manual plans you edit are merged with ingested ones.
    if (url.pathname === "/trips" && request.method === "POST") {
      const store = await loadStore(env, currentUid);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return cors(json({ error: "invalid trip body" }, 400));
      const id = body.id || uid();
      const existing = store.trips[id];
      const start = norm(body.start);
      const end = norm(body.end);
      const undecided = Boolean(body.dateUndecided || !isDate(start) || !isDate(end));
      const rawSegs = Array.isArray(body.segments) ? body.segments : [];
      const maxSegDay = rawSegs.reduce((mx, s) => Math.max(mx, parseInt(s && (s.endDay || s.day), 10) || 0), 0);
      const explicitDays = parseInt(body.days, 10);
      const days = undecided
        ? (explicitDays >= 1 ? explicitDays : Math.max(1, (existing && parseInt(existing.days, 10)) || 0, maxSegDay))
        : dayCountISO(start, end);
      const versionTag = body.versionTag !== undefined ? String(body.versionTag || "").trim() : ((existing && existing.versionTag) || "");
      if (existing) {
        const wasUndecided = isUndecidedTrip(existing);
        const bySidOrConf = new Map();
        for (const rs of rawSegs) {
          if (!rs || typeof rs !== "object") continue;
          if (rs.sid) bySidOrConf.set("sid:" + rs.sid, rs);
          if (rs.conf) bySidOrConf.set("conf:" + rs.conf, rs);
        }
        let ingested = (existing.segments || []).filter((s) => s.source && s.source !== "manual").map((s) => {
          const out = { ...s };
          const incoming = (s.sid && bySidOrConf.get("sid:" + s.sid)) || (s.conf && bySidOrConf.get("conf:" + s.conf));
          if (incoming) {
            const ls = normLiveStatus(incoming.liveStatus);
            if (ls) out.liveStatus = ls; else delete out.liveStatus;
            if (incoming.actualAt) out.actualAt = String(incoming.actualAt).trim().slice(0, 16); else delete out.actualAt;
            if (Array.isArray(incoming.deadlines)) {
              const cd = sanitizeDeadlinesList(incoming.deadlines);
              if (cd.length) out.deadlines = cd; else delete out.deadlines;
            }
            if (incoming.cost && typeof incoming.cost === "object") {
              const cc = sanitizeCostPayload(incoming.cost);
              if (cc) out.cost = cc; else delete out.cost;
            }
          }
          return out;
        });
        if (!wasUndecided && undecided && isDate(existing.start)) {
          ingested = ingested.map((s) => convertSegToUndecided({ ...s }, existing.start, days));
        } else if (wasUndecided && undecided) {
          ingested = ingested.map((s) => convertSegToUndecided({ ...s }, "", days));
        } else if (wasUndecided && !undecided && isDate(start)) {
          ingested = ingested.map((s) => mapSegToDate({ ...s }, start, days));
        }
        const manualRaw = rawSegs.filter((s) => !s.source || s.source === "manual").map((s) => {
          const out = { ...s };
          if (out.gpx && typeof out.gpx === "object") { const cg = sanitizeGpxPayload(out.gpx); if (cg) out.gpx = cg; else delete out.gpx; }
          if (out.menu && typeof out.menu === "object") { const cm = sanitizeMenuPayload(out.menu); if (cm) out.menu = cm; else delete out.menu; }
          if (Array.isArray(out.attachments)) out.attachments = sanitizeAttachmentsList(out.attachments);
          if (Array.isArray(out.links)) out.links = sanitizeLinksList(out.links);
          if (Array.isArray(out.spots)) {
            const cs = sanitizeSpotsList(out.spots);
            if (cs.length) out.spots = cs; else delete out.spots;
          }
          if (Array.isArray(out.deadlines)) {
            const cd = sanitizeDeadlinesList(out.deadlines);
            if (cd.length) out.deadlines = cd; else delete out.deadlines;
          }
          if (out.cost && typeof out.cost === "object") {
            const cc = sanitizeCostPayload(out.cost);
            if (cc) out.cost = cc; else delete out.cost;
          } else delete out.cost;
          const ls = normLiveStatus(out.liveStatus);
          if (ls) out.liveStatus = ls; else delete out.liveStatus;
          if (out.actualAt) out.actualAt = String(out.actualAt).trim().slice(0, 16); else delete out.actualAt;
          if (out.route) { const nr = normRouteKey(out.route); if (nr) out.route = nr; else delete out.route; } else delete out.route;
          if (out.unscheduled) { out.unscheduled = true; out.start = ""; out.end = ""; delete out.day; delete out.endDay; delete out.startTime; delete out.endTime; } else delete out.unscheduled;
          return out;
        });
        const manual = undecided
          ? manualRaw.map((s) => convertSegToUndecided({ ...s }, !wasUndecided && isDate(existing.start) ? existing.start : "", days))
          : (wasUndecided && isDate(start)
              ? manualRaw.map((s) => (!s.unscheduled && !s.start && s.day ? mapSegToDate({ ...s }, start, days) : s))
              : manualRaw);
        const staleCalId = (!wasUndecided && undecided && existing.calEventId) ? existing.calEventId : "";
        const nextLinks = body.links !== undefined ? sanitizeLinksList(body.links) : sanitizeLinksList(existing.links || []);
        const nextAtts = body.attachments !== undefined ? sanitizeAttachmentsList(body.attachments) : sanitizeAttachmentsList(existing.attachments || []);
        const nextLogs = body.logs !== undefined ? sanitizeLogsList(body.logs) : sanitizeLogsList(existing.logs || []);
        const nextDeadlines = body.deadlines !== undefined ? sanitizeDeadlinesList(body.deadlines) : sanitizeDeadlinesList(existing.deadlines || []);
        const nextPacking = body.packing !== undefined ? sanitizePackingList(body.packing) : sanitizePackingList(existing.packing || []);
        const nextDr = body.dayRoutes !== undefined
          ? sanitizeDayRoutes(body.dayRoutes, { start: undecided ? "" : start, dateUndecided: undecided, days })
          : sanitizeDayRoutes(existing.dayRoutes, { start: undecided ? "" : start, dateUndecided: undecided, days });
        const nextPax = body.travelers !== undefined || body.pax !== undefined
          ? normTripTravelers(body.travelers !== undefined ? body.travelers : body.pax)
          : normTripTravelers(existing.travelers);
        const nextBudget = body.budget !== undefined ? normTripBudget(body.budget) : normTripBudget(existing.budget);
        store.trips[id] = { ...existing, from: body.from, to: body.to,
          start: undecided ? "" : start, end: undecided ? "" : end,
          dateUndecided: undecided, days, versionTag,
          activeRoute: body.activeRoute !== undefined ? normRouteKey(body.activeRoute) : normRouteKey(existing.activeRoute),
          calEventId: staleCalId ? "" : (existing.calEventId || ""),
          label: body.label, notes: body.notes || "",
          timezone: body.timezone !== undefined ? body.timezone : (existing.timezone || ""),
          homeTimezone: body.homeTimezone !== undefined ? body.homeTimezone : (existing.homeTimezone || ""),
          currency: body.currency !== undefined ? String(body.currency || "").trim().toUpperCase().slice(0, 8) : (existing.currency || ""),
          links: nextLinks,
          attachments: nextAtts,
          logs: nextLogs,
          deadlines: nextDeadlines,
          packing: nextPacking,
          segments: dedupeSegs([...manual, ...ingested]),
          photo: body.photo !== undefined ? body.photo : (existing.photo || ""), updatedAt: Date.now() };
        if (nextPax > 0) store.trips[id].travelers = nextPax; else delete store.trips[id].travelers;
        if (nextBudget !== null) store.trips[id].budget = nextBudget; else delete store.trips[id].budget;
        if (!nextDeadlines.length) delete store.trips[id].deadlines;
        if (!nextPacking.length) delete store.trips[id].packing;
        if (Object.keys(nextDr).length) store.trips[id].dayRoutes = nextDr;
        else delete store.trips[id].dayRoutes;
        if (undecided) clampDraftSegments(store.trips[id], days);
        if (staleCalId && currentUid === "usr_admin") {
          await queueCalendarDeleteBeforeSave(env, staleCalId);
        }
        try {
          await saveStore(env, store, currentUid);
        } catch (saveErr) {
          if (staleCalId && currentUid === "usr_admin") {
            await rollbackCalendarQueueIfStillDated(env, currentUid, staleCalId).catch(() => {});
          }
          throw saveErr;
        }
        if (staleCalId && currentUid === "usr_admin") {
          ctx.waitUntil(deleteCalendarEventQueued(env, staleCalId));
        }
      } else {
        const cleanNewSegs = rawSegs.map((s) => {
          if (!s || typeof s !== "object") return s;
          const copy = { ...s };
          if (!copy.sid) copy.sid = uid();
          if (!copy.conf) copy.conf = "man:" + copy.sid;
          if (!copy.source) copy.source = "manual";
          if (copy.gpx && typeof copy.gpx === "object") {
            const cg = sanitizeGpxPayload(copy.gpx);
            if (cg) copy.gpx = cg; else delete copy.gpx;
          }
          if (copy.menu && typeof copy.menu === "object") {
            const cm = sanitizeMenuPayload(copy.menu);
            if (cm) copy.menu = cm; else delete copy.menu;
          }
          if (Array.isArray(copy.attachments)) copy.attachments = sanitizeAttachmentsList(copy.attachments);
          if (Array.isArray(copy.links)) copy.links = sanitizeLinksList(copy.links);
          if (Array.isArray(copy.spots)) {
            const cs = sanitizeSpotsList(copy.spots);
            if (cs.length) copy.spots = cs; else delete copy.spots;
          }
          if (Array.isArray(copy.deadlines)) {
            const cd = sanitizeDeadlinesList(copy.deadlines);
            if (cd.length) copy.deadlines = cd; else delete copy.deadlines;
          }
          if (copy.cost && typeof copy.cost === "object") {
            const cc = sanitizeCostPayload(copy.cost);
            if (cc) copy.cost = cc; else delete copy.cost;
          } else delete copy.cost;
          const ls = normLiveStatus(copy.liveStatus);
          if (ls) copy.liveStatus = ls; else delete copy.liveStatus;
          if (copy.actualAt) copy.actualAt = String(copy.actualAt).trim().slice(0, 16); else delete copy.actualAt;
          if (copy.route) { const nr = normRouteKey(copy.route); if (nr) copy.route = nr; else delete copy.route; } else delete copy.route;
          if (copy.unscheduled) { copy.unscheduled = true; copy.start = ""; copy.end = ""; delete copy.day; delete copy.endDay; delete copy.startTime; delete copy.endTime; } else delete copy.unscheduled;
          return copy;
        });
        const initSegs = undecided
          ? cleanNewSegs.map((s) => convertSegToUndecided({ ...s }, "", days))
          : cleanNewSegs;
        const initDr = sanitizeDayRoutes(body.dayRoutes, { start: undecided ? "" : start, dateUndecided: undecided, days });
        const initDl = sanitizeDeadlinesList(body.deadlines);
        const initPk = sanitizePackingList(body.packing);
        const initPax = normTripTravelers(body.travelers ?? body.pax);
        const initBudget = normTripBudget(body.budget);
        store.trips[id] = { id, from: body.from || "", to: body.to || "",
          start: undecided ? "" : start, end: undecided ? "" : end,
          dateUndecided: undecided, days, versionTag,
          activeRoute: normRouteKey(body.activeRoute),
          ...(Object.keys(initDr).length ? { dayRoutes: initDr } : {}),
          label: body.label || "", notes: body.notes || "",
          timezone: body.timezone || "",
          homeTimezone: body.homeTimezone || "",
          currency: body.currency ? String(body.currency).trim().toUpperCase().slice(0, 8) : "",
          ...(initPax > 0 ? { travelers: initPax } : {}),
          ...(initBudget !== null ? { budget: initBudget } : {}),
          links: sanitizeLinksList(body.links),
          attachments: sanitizeAttachmentsList(body.attachments),
          logs: sanitizeLogsList(body.logs),
          ...(initDl.length ? { deadlines: initDl } : {}),
          ...(initPk.length ? { packing: initPk } : {}),
          segments: initSegs,
          photo: body.photo || "", updatedAt: Date.now() };
        if (undecided) clampDraftSegments(store.trips[id], days);
        await saveStore(env, store, currentUid);
      }
      if (currentUid === "usr_admin" && !undecided && isDate(start) && isDate(end)) {
        ctx.waitUntil(debouncedEditSync(env)); // enrich from calendar/email, coalescing rapid edits
      }
      return cors(json(store.trips[id]));
    }
    // Delete a trip from the hub. Without this, a delete in the app only removed
    // the local copy and the worker's copy resurrected it on every refresh.
    if (url.pathname === "/trips/delete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const store = await loadStore(env, currentUid);
      const t = body && body.id ? store.trips[body.id] : null;
      if (t) {
        if (t.shareToken) await env.TRIPS.delete("share:" + t.shareToken);
        delete store.trips[body.id];
        await saveStore(env, store, currentUid);
      }
      return cors(json({ ok: true, deleted: !!t }));
    }
    // Delete ONE plan and remember it. You deleted it on purpose (a hotel that
    // replied about an event, not your trip), so it must never come back: the
    // segment's conf is tombstoned in store.deletedSegs, and addSegment refuses
    // to re-add any conf listed there - blocking every source (calendar re-read,
    // Gmail re-scan, Clean re-import). Manual plans are removed too.
    if (url.pathname === "/segments/delete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const store = await loadStore(env, currentUid);
      const t = body && body.tripId ? store.trips[body.tripId] : null;
      let removed = 0;
      if (t) {
        store.deletedSegs = store.deletedSegs || {};
        const conf = body.conf || "";
        const sid = body.sid || "";
        const before = (t.segments || []).length;
        t.segments = (t.segments || []).filter((s) => {
          const hit = (conf && s.conf === conf) || (sid && s.sid === sid);
          if (hit && s.conf) store.deletedSegs[s.conf] = Date.now();  // tombstone by conf
          return !hit;
        });
        removed = before - t.segments.length;
        // Also tombstone the conf the app sent even if the stored copy differs,
        // so a re-ingest in flight can't slip it back in.
        if (conf) store.deletedSegs[conf] = Date.now();
        if (removed) t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
      }
      return cors(json({ ok: true, removed }));
    }
    // Mint (or revoke / configure TTL + hideSensitive) the companion-view token for one trip.
    if (url.pathname === "/trips/share" && request.method === "POST") {
      const rawB = await request.json().catch(() => null);
      const body = (rawB && typeof rawB === "object" && !Array.isArray(rawB)) ? rawB : {};
      const store = await loadStore(env, currentUid);
      const t = store.trips[body.id];
      if (!t) return cors(json({ error: "no such trip" }, 404));
      if (body.revoke) {
        if (t.shareToken) await env.TRIPS.delete("share:" + t.shareToken);
        delete t.shareToken;
        delete t.shareOpts;
        t.updatedAt = Date.now();
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, revoked: true }));
      }
      if (!t.shareToken) t.shareToken = randHex(16);
      let expiresAt = "";
      if (body.expiresAt === null || body.expiresDays === null || body.expiresDays === 0) expiresAt = "";
      else if (body.expiresAt !== undefined && body.expiresAt !== "") {
        const dt = new Date(body.expiresAt);
        if (!Number.isFinite(dt.getTime())) return cors(json({ error: "invalid expiresAt" }, 400));
        expiresAt = dt.toISOString();
      } else if (body.expiresDays !== undefined && body.expiresDays !== "") {
        const days = Number(body.expiresDays);
        if (!Number.isFinite(days) || days < 0 || days > 36500) return cors(json({ error: "expiresDays must be 0..36500" }, 400));
        expiresAt = days === 0 ? "" : new Date(Date.now() + days * 86400000).toISOString();
      } else if (t.shareOpts && t.shareOpts.expiresAt) expiresAt = t.shareOpts.expiresAt;
      const hideSensitive = body.hideSensitive !== undefined ? Boolean(body.hideSensitive) : Boolean(t.shareOpts && t.shareOpts.hideSensitive);
      t.shareOpts = { ...(expiresAt ? { expiresAt } : {}), ...(hideSensitive ? { hideSensitive: true } : {}) };
      t.updatedAt = Date.now();
      await saveStore(env, store, currentUid);
      await env.TRIPS.put("share:" + t.shareToken, JSON.stringify({ uid: currentUid, tripId: t.id, ...t.shareOpts }));
      return cors(json({ ok: true, url: url.origin + "/t/" + t.shareToken, ...t.shareOpts }));
    }
    // UI routes for Deadline Radar, Documents Expiry, Trip Validate, and Template Clone
    if (url.pathname === "/deadlines" && request.method === "GET") {
      const store = await loadStore(env, currentUid);
      const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get("days") || "45", 10) || 45));
      const includeDone = url.searchParams.get("includeDone") === "1";
      const tripId = (url.searchParams.get("tripId") || "").trim();
      const deadlines = collectAllDeadlines(store, { days, includeDone, tripId });
      return cors(json({ ok: true, deadlines, overdueCount: deadlines.filter((d) => d.overdue).length }));
    }
    if (url.pathname === "/deadlines/toggle" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const did = String(body.did || "").trim();
      if (!did) return cors(json({ error: "did required" }, 400));
      const store = await loadStore(env, currentUid);
      let found = null, targetTrip = null;
      for (const t of Object.values(store.trips || {})) {
        const tl = (t.deadlines || []).find((x) => x && x.did === did);
        if (tl) { found = tl; targetTrip = t; break; }
        for (const s of (t.segments || [])) {
          const sl = (s.deadlines || []).find((x) => x && x.did === did);
          if (sl) { found = sl; targetTrip = t; break; }
        }
        if (found) break;
      }
      if (!found || !targetTrip) return cors(json({ error: "deadline not found" }, 404));
      found.done = body.done !== undefined ? Boolean(body.done) : !found.done;
      targetTrip.updatedAt = Date.now();
      await saveStore(env, store, currentUid);
      return cors(json({ ok: true, did, done: found.done }));
    }
    if (url.pathname === "/documents") {
      const store = await loadStore(env, currentUid);
      if (request.method === "GET") {
        return cors(json({ ok: true, documents: sanitizeDocumentsList(store.documents || []) }));
      }
      if (request.method === "POST" || request.method === "PUT") {
        const body = await request.json().catch(() => null);
        const list = Array.isArray(body) ? body : (body && Array.isArray(body.documents) ? body.documents : null);
        if (!list) return cors(json({ error: "documents array required" }, 400));
        store.documents = sanitizeDocumentsList(list);
        await saveStore(env, store, currentUid);
        return cors(json({ ok: true, documents: store.documents }));
      }
    }
    if (url.pathname === "/trips/validate" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const store = await loadStore(env, currentUid);
      const t = body && body.id ? store.trips[body.id] : null;
      if (!t) return cors(json({ error: "Trip not found" }, 404));
      const route = body && body.route !== undefined ? String(body.route || "") : "";
      const issues = await validateTripItinerary(t, store.documents || [], env, { checkPlaces: Boolean(body.checkPlaces), route });
      return cors(json({ ok: true, issues, costSummary: computeTripCostSummary(t) }));
    }
    if (url.pathname === "/trips/packing" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const store = await loadStore(env, currentUid);
      const t = body && body.id ? store.trips[body.id] : null;
      if (!t) return cors(json({ error: "Trip not found" }, 404));
      const itemsIn = Array.isArray(body.packing) ? body.packing : (Array.isArray(body.items) ? body.items : null);
      if (!itemsIn) return cors(json({ error: "packing array required" }, 400));
      const cleanPk = sanitizePackingList(itemsIn);
      if (cleanPk.length) t.packing = cleanPk;
      else delete t.packing;
      t.updatedAt = Date.now();
      await saveStore(env, store, currentUid);
      return cors(json({ ok: true, packing: t.packing || [] }));
    }
    if (url.pathname === "/trips/clone-template" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const store = await loadStore(env, currentUid);
      const src = body && body.id ? store.trips[body.id] : null;
      if (!src) return cors(json({ error: "Trip not found" }, 404));
      const tpl = cloneTripAsTemplate(src, body && body.label, body && body.versionTag);
      store.trips[tpl.id] = tpl;
      await saveStore(env, store, currentUid);
      return cors(json({ ok: true, trip: tpl }));
    }
    // Mint (once) the private calendar-feed URL.
    if (url.pathname === "/ics/token" && request.method === "POST") {
      let tok = (await env.TRIPS.get("ics_token:" + currentUid)) || "";
      if (!tok) {
        tok = randHex(16);
        await env.TRIPS.put("ics_token:" + currentUid, tok);
        await env.TRIPS.put("ics_uid:" + tok, currentUid);
        if (currentUid === "usr_admin") {
          await env.TRIPS.put("ics_token", tok);
        }
      }
      return cors(json({ ok: true, url: url.origin + "/cal.ics?t=" + tok }));
    }
    // Safety net: weekly snapshots (taken Sundays before the daily sync) plus
    // the automatic pre-restore/pre-reset copy. List them / restore one.
    if (url.pathname === "/backups" && request.method === "GET") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Snapshots are restricted to administrator" }, 403));
      const out = [];
      for (const slot of ["0", "1", "2", "3", "pre"]) {
        const raw = await env.TRIPS.get("backup:" + slot);
        if (!raw) continue;
        try { const b = JSON.parse(raw); const s = JSON.parse(b.raw);
          out.push({ slot, at: b.at, trips: Object.keys(s.trips || {}).length }); } catch (e) {}
      }
      out.sort((a, b) => b.at - a.at);
      return cors(json({ ok: true, backups: out }));
    }
    if (url.pathname === "/backups/restore" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Snapshots and restore are restricted to administrator" }, 403));
      const body = await request.json().catch(() => ({}));
      const raw = await env.TRIPS.get("backup:" + String(body.slot));
      if (!raw) return cors(json({ error: "no such snapshot" }, 404));
      const b = JSON.parse(raw);
      // keep what is being replaced, so a restore is itself restorable
      const cur = await env.TRIPS.get("store:usr_admin") || await env.TRIPS.get("store");
      if (cur) await env.TRIPS.put("backup:pre", JSON.stringify({ at: Date.now(), raw: cur }));
      await env.TRIPS.put("store", b.raw);
      await env.TRIPS.put("store:usr_admin", b.raw);
      const s = JSON.parse(b.raw);
      return cors(json({ ok: true, trips: Object.keys(s.trips || {}).length }));
    }
    // Manual trigger (handy while testing). Cron calls runSync on its own.
    // Awaited so the response means the sync actually finished and the store is
    // fresh. ?only=gmail runs a cheap email-only pass and the response carries
    // gmail stats {parsed,failed,filed,unfiled,remaining} so the app can keep
    // draining a backlog until remaining hits zero - no guessing.
    if (url.pathname === "/sync" && request.method === "POST") {
      if (currentUid !== "usr_admin") return cors(json({ error: "Google Calendar & Gmail sync is restricted to administrator" }, 403));
      const stats = await runSync(env, url.searchParams.get("only") || "");
      return cors(json(Object.assign({ ok: true }, stats)));
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    // 18:00 daily = the full sync (calendar + email + calendar write). The
    // hourly tick is the cheap email-only drain: it finishes what a closed
    // phone screen started and files fresh forwards within the hour. When
    // nothing new is waiting it costs ~4 subrequests and zero Claude tokens.
    const full = event.cron === "0 18 * * *";
    ctx.waitUntil((async () => {
      if (full) await maybeSnapshot(env);   // Sundays: keep a weekly copy BEFORE the day's sync touches anything
      await runSync(env, full ? "" : "gmail");
    })());
  },
};

// Every trip create/edit kicks a sync so the new trip is enriched from your
// calendar and inbox, but a burst of edits used to fire one full sync EACH. So
// per-edit syncs debounce: each save schedules the run 4s out and supersedes
// any earlier pending one, so mashing Save five times costs one sync cycle.
// (Isolate-local state - separate isolates can't coalesce, but one person
// editing hits one isolate.)
let editSyncGen = 0;
async function debouncedEditSync(env) {
  const gen = ++editSyncGen;
  await new Promise((r) => setTimeout(r, 4000));
  if (gen !== editSyncGen) return;   // a newer edit superseded this one
  try { await runSync(env); } catch (e) { console.error("edit sync", e); }
}

async function runSync(env, only) {
  const store = await loadStore(env);
  const origSeenResetAt = store.seenResetAt || 0;
  const origPlansResetAt = store.plansResetAt || 0;
  store._newlySeenEmails = {};
  const origTripMeta = {};
  const segSigKey = (s) => s.conf || (s.type + "|" + s.name + "|" + (s.start || ("D" + (s.day || "") + ":" + (s.startTime || ""))));
  const segContentSnap = (s) => JSON.stringify([s.name || "", s.address || "", s.note || "", s.start || "", s.end || ""]);
  for (const [id, tr] of Object.entries(store.trips || {})) {
    const snaps = {};
    for (const s of ((tr && tr.segments) || [])) {
      if (s) snaps[segSigKey(s)] = segContentSnap(s);
    }
    origTripMeta[id] = {
      updatedAt: (tr && tr.updatedAt) || 0,
      calEventId: (tr && tr.calEventId) || "",
      segSnaps: snaps
    };
  }
  const stats = { gmail: null };
  const full = only !== "gmail";
  // Email runs BEFORE the calendar work. A Worker request has a hard cap on
  // outbound calls (~50 on the free plan) and a calendar-heavy sync used to
  // spend them all before a single email was parsed - forwarded bookings
  // silently never arrived. Bookings outrank calendar polish; and the app can
  // drain a big backlog with cheap /sync?only=gmail passes that skip the rest.
  // Email-only passes have the request almost to themselves, so they read 20
  // emails instead of 10 (2 calls each + overhead still fits the free cap).
  try { stats.gmail = await ingestFromGmail(store, env, full ? 10 : 20); } catch (e) { console.error("gmail", e); }
  if (full) {
    try { await ingestFromCalendar(store, env); } catch (e) { console.error("calendar", e); }
  }
  const mergeSyncIntoBaseStore = (syncStore, baseStore, calMap) => {
    const droppedEmailIds = new Set();
    const calDeletes = [];
    if (Array.isArray(syncStore.unfiled) && syncStore.unfiled.length) {
      const seenUnfiled = new Set((baseStore.unfiled || []).map((u) => JSON.stringify(u)));
      baseStore.unfiled = baseStore.unfiled || [];
      for (const u of syncStore.unfiled) {
        const cleanU = u && u._emailId ? (() => { const c = { ...u }; delete c._emailId; return c; })() : u;
        const k = JSON.stringify(cleanU);
        if (!seenUnfiled.has(k)) { seenUnfiled.add(k); baseStore.unfiled.push(cleanU); }
      }
      if (baseStore.unfiled.length > 20) baseStore.unfiled = baseStore.unfiled.slice(-20);
    }
    const emailTargets = syncStore._emailToTrips || {};
    for (const [id, st] of Object.entries(syncStore.trips || {})) {
      const meta = origTripMeta[id];
      const origCalId = (meta && meta.calEventId) || "";
      const calIdCreated = calMap && calMap[id] ? calMap[id] : "";
      const lt = baseStore.trips[id];
      if (!lt) {
        if (!Object.prototype.hasOwnProperty.call(origTripMeta, id)) {
          const clonedNew = JSON.parse(JSON.stringify(st));
          if (calIdCreated) clonedNew.calEventId = calIdCreated;
          baseStore.trips[id] = clonedNew;
        } else {
          if (calIdCreated) calDeletes.push(calIdCreated);
          for (const [eid, tids] of Object.entries(emailTargets)) {
            if (tids.includes(id)) droppedEmailIds.add(eid);
          }
        }
        continue;
      }
      if (isUndecidedTrip(lt)) {
        if (calIdCreated) calDeletes.push(calIdCreated);
        for (const [eid, tids] of Object.entries(emailTargets)) {
          if (tids.includes(id)) droppedEmailIds.add(eid);
        }
        continue;
      }
      const liveWasUnchanged = Boolean(meta && (lt.updatedAt || 0) === meta.updatedAt);
      const origSnaps = (meta && meta.segSnaps) || {};
      const segEmailMap = syncStore._segEmailMap || {};
      for (const s of (st.segments || [])) {
        if (!s || !s.source || s.source === "manual") continue;
        const sk = segSigKey(s);
        const isNewOrUpdated = !Object.prototype.hasOwnProperty.call(origSnaps, sk) || origSnaps[sk] !== segContentSnap(s);
        if (!isNewOrUpdated) continue;
        const srcEid = segEmailMap[sk];
        const segDate = s.start ? s.start.slice(0, 10) : "";
        if (!liveWasUnchanged && !Object.prototype.hasOwnProperty.call(origSnaps, sk) && isDate(segDate) && isDate(lt.start) && isDate(lt.end)) {
          const coversLive = segDate >= lt.start && segDate <= lt.end;
          if (!coversLive && !(syncStore._datelessSegSigs && syncStore._datelessSegSigs.has(sk))) {
            if (srcEid) droppedEmailIds.add(srcEid);
            continue;
          }
        }
        addSegment(lt, s, baseStore);
      }
      if (calIdCreated) {
        if ((lt.calEventId || "") === origCalId && !isUndecidedTrip(lt)) {
          lt.calEventId = calIdCreated;
          lt.updatedAt = Math.max(Date.now(), (lt.updatedAt || 0) + 1);
        } else {
          calDeletes.push(calIdCreated);
        }
      }
    }
    return { droppedEmailIds, calDeletes };
  };

  // Re-load current store before merging or writing Google Calendar so user edits
  // (draft conversions, deletions, resets) are respected BEFORE creating external events.
  const preCalStore = await loadStore(env);
  if ((preCalStore.plansResetAt || 0) !== origPlansResetAt) {
    return stats;
  }
  let calCreatedMap = {};
  if (full) {
    const calInputStore = JSON.parse(JSON.stringify(preCalStore));
    mergeSyncIntoBaseStore(store, calInputStore, null);
    let createdCalIds = [];
    try { createdCalIds = (await writeTripsToCalendar(calInputStore, env, { useProvidedStore: true })) || []; } catch (e) { console.error("cal write", e); }
    for (const item of createdCalIds) {
      if (item && item.tripId && item.calEventId) calCreatedMap[item.tripId] = item.calEventId;
    }
  }
  // Re-load post-calendar store and rebase sync results + created calendar IDs onto it
  // so edits made during external Google Calendar calls are never overwritten.
  const finalBase = full ? await loadStore(env) : preCalStore;
  if ((finalBase.plansResetAt || 0) !== origPlansResetAt) {
    for (const cid of Object.values(calCreatedMap)) {
      await queueCalendarDeleteBeforeSave(env, cid);
    }
    return stats;
  }
  const { droppedEmailIds, calDeletes } = mergeSyncIntoBaseStore(store, finalBase, calCreatedMap);
  for (const cid of calDeletes) {
    await queueCalendarDeleteBeforeSave(env, cid);
  }
  finalBase.seenEmails = finalBase.seenEmails || {};
  if ((finalBase.seenResetAt || 0) === origSeenResetAt) {
    for (const [eid, val] of Object.entries(store._newlySeenEmails || {})) {
      // Do not mark an email as seen if ANY booking in that email was dropped because its
      // target trip became a draft or was deleted mid-sync; retryable addSegment is idempotent.
      if (droppedEmailIds.has(eid)) continue;
      finalBase.seenEmails[eid] = val;
    }
  }
  if (stats.gmail && Array.isArray(store._fetchedEmailIds)) {
    stats.gmail.remaining = store._fetchedEmailIds.filter((eid) => !finalBase.seenEmails[eid]).length;
  }
  await saveStore(env, finalBase);
  return stats;
}

/* ------------------------------- geocoder ------------------------------ */
function maskIcs(u) { u = (u || "").split("?")[0]; return u.length > 56 ? u.slice(0, 30) + "…" + u.slice(-18) : u; }
// Free geocoder (same one the app uses) to match a booking's city to the right
// trip even when the names differ (e.g. "Funchal" -> a "Madeira" trip).
async function geocodeName(name) {
  try {
    const r = await fetch("https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&name=" + encodeURIComponent(name));
    if (r.ok) { const d = await r.json(); const g = (d.results || [])[0]; if (g) return { name: g.name, admin1: g.admin1, country: g.country }; }
  } catch (e) {}
  return null;
}

/* --------------------------- Calendar ingest --------------------------- */
// Reads Google Calendar events overlapping each trip and attaches them as segments.
// This is the cleanest source: the Booking.com / Airbnb items you already add to your calendar.

async function ingestFromCalendar(store, env) {
  const token = await googleToken(env);
  if (!token) return ingestFromICS(store, env);                // easy path: secret iCal address, no OAuth
  const calId = env.GOOGLE_CALENDAR_ID || "primary";
  for (const t of Object.values(store.trips)) {
    if (!t.start || !t.end) continue;
    const timeMin = new Date(t.start + "T00:00:00Z").toISOString();
    const timeMax = new Date(t.end + "T23:59:59Z").toISOString();
    const u = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`
      + `?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime`;
    const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) continue;
    const data = await res.json();
    for (const ev of data.items || []) {
      if (ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.travelSyncTrip) continue; // skip events we wrote
      const type = guessType(ev.summary || "");
      const hasGuests = (ev.attendees || []).length > 1;
      const timed = !!(ev.start && ev.start.dateTime);
      // travel-relevant only: bookings by type, anything with a place, or a real
      // timed invite with guests - never bare all-day agenda titles
      if (type === "other" && !ev.location && !(hasGuests && timed)) continue;
      const seg = {
        type,
        name: ev.summary || "Event",
        start: norm(ev.start && (ev.start.dateTime || ev.start.date)),
        end: norm(ev.end && (ev.end.dateTime || ev.end.date)),
        address: cleanLoc(ev.location),
        note: evNote(ev),
        conf: "gcal:" + ev.id,
        source: "calendar",
      };
      addSegment(t, seg, store);
    }
  }
}

// The no-OAuth path: the calendar's "Secret address in iCal format" pasted in
// Settings (Google Calendar -> your calendar -> Integrate calendar). Read-only,
// but Gmail auto-adds flights/hotels to the calendar, so most bookings arrive
// here anyway. Same segment mapping and dedupe keys as the API path above, so
// upgrading to full OAuth later never duplicates a segment.
async function ingestFromICS(store, env) {
  const icsUrl = (await env.TRIPS.get("g_ics")) || "";
  if (!icsUrl) return;
  const res = await fetch(icsUrl);
  if (!res.ok) return;
  const events = parseICS(await res.text());
  for (const t of Object.values(store.trips)) {
    if (!t.start || !t.end) continue;
    for (const ev of events) {
      if (!ev.start || ev.start > t.end || (ev.end || ev.start) < t.start) continue;
      if (/^Trip: /.test(ev.summary || "")) continue;          // our own write-back events
      const type = guessType(ev.summary || "");
      if (type === "other" && !ev.location && !(ev.att > 1 && ev.time)) continue; // agenda noise, not travel
      addSegment(t, {
        type,
        name: ev.summary || "Event",
        start: ev.start,
        end: ev.end || ev.start,
        note: [ev.time, cleanDesc(ev.desc).slice(0, 160)].filter(Boolean).join(" \u00b7 "),
        address: cleanLoc(ev.location),
        conf: "gcal:" + (ev.uid || "").replace(/@google\.com$/, ""),
        source: "calendar",
      }, store);
    }
  }
}
function parseICS(text) {
  const lines = text.replace(/\r/g, "").split("\n"), unfolded = [];
  for (const l of lines) {                                     // RFC 5545 line unfolding
    if ((l.startsWith(" ") || l.startsWith("\t")) && unfolded.length) unfolded[unfolded.length - 1] += l.slice(1);
    else unfolded.push(l);
  }
  const out = []; let ev = null;
  const day = (v) => { const m = v.match(/(\d{4})(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : ""; };
  const unesc = (s) => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");
  for (const l of unfolded) {
    if (l === "BEGIN:VEVENT") { ev = {}; continue; }
    if (l === "END:VEVENT") { if (ev) out.push(ev); ev = null; continue; }
    if (!ev) continue;
    const i = l.indexOf(":"); if (i < 0) continue;
    const key = l.slice(0, i).split(";")[0], val = l.slice(i + 1);
    if (key === "UID") ev.uid = val;
    else if (key === "SUMMARY") ev.summary = unesc(val);
    else if (key === "LOCATION") ev.location = unesc(val);
    else if (key === "DESCRIPTION") ev.desc = unesc(val);
    else if (key === "ATTENDEE") ev.att = (ev.att || 0) + 1;
    else if (key === "DTSTART") { ev.start = day(val); const tm = val.match(/T(\d{2})(\d{2})/); if (tm) ev.time = tm[1] + ":" + tm[2]; }
    else if (key === "DTEND") ev.end = day(val);
  }
  return out;
}

// Normalise a city name for loose matching (lowercase, strip accents).
function normCity(s) {
  return (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

/* ----------------------------- Gmail ingest ---------------------------- */
// For confirmations that only land in email (drivers, transfers). Claude does the extraction.
// SWAP TO TRIPIT: if you would rather not maintain extraction, replace this whole function with a
// single GET https://api.tripit.com/v1/list/object/traveler/true/format/json (OAuth) and map the
// air/lodging/car objects into segments. Same downstream code.

// One year of lookback, multilingual keywords, and the common booking senders.
// Shared by the ingest and by /google/test's match count.
const GMAIL_TERMS = 'from:booking.com OR from:airbnb.com OR from:hotels.com OR from:expedia.com '
  + 'OR from:agoda.com OR from:trip.com OR from:uber.com OR from:bolt.eu '
  + 'OR subject:(confirmation OR itinerary OR reservation OR booking OR hotel OR "check-in" '
  + 'OR reserva OR confirmacao OR "confirma\u00e7\u00e3o" OR boeking OR bevestiging OR reservering OR pickup)';
// Forward-to-ingest: anything sent to you+trip@your-address is always picked
// up, whatever the sender or subject - forward a confirmation to yourself
// with "+trip" added before the @ and the next sync files it.
async function gmailQuery(env, token) {
  let plus = "";
  try {
    const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { Authorization: `Bearer ${token}` } });
    if (r.ok) {
      const em = ((await r.json()).emailAddress || "");
      if (em.includes("@")) { plus = em.replace("@", "+trip@"); await env.TRIPS.put("g_email", em); }
    }
  } catch (e) {}
  if (!plus) {   // profile call hiccuped: fall back to the cached address so +trip forwards are NEVER dropped from the search
    const em = (await env.TRIPS.get("g_email")) || "";
    if (em.includes("@")) plus = em.replace("@", "+trip@");
  }
  return "newer_than:1y (" + GMAIL_TERMS + (plus ? " OR to:" + plus : "") + ")";
}

// Returns honest stats so the caller can SEE what happened instead of
// guessing: parsed / failed (parser unreachable, will retry) / filed into
// trips / unfiled (no trip covers the dates) / remaining (matching emails
// still unread - the app keeps running passes until this is 0).
async function ingestFromGmail(store, env, maxEmails) {
  const out = { parsed: 0, failed: 0, filed: 0, unfiled: 0, remaining: 0 };
  const token = await googleToken(env);
  if (!token) return out;                                      // Google not connected yet
  // Page through matches (newest first) so older bookings are reachable even
  // when newer emails also match - the old top-25 window could never get past
  // them. Cap per-page and total to stay inside Workers subrequest limits.
  const q = await gmailQuery(env, token);
  let ids = [], pageToken = "";
  for (let page = 0; page < 2 && ids.length < 200; page++) {
    const listRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=100&q=${encodeURIComponent(q)}`
        + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""),
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!listRes.ok) return out;
    const list = await listRes.json();
    ids = ids.concat((list.messages || []).map((m) => m.id));
    pageToken = list.nextPageToken;
    if (!pageToken) break;
  }
  store.seenEmails = store.seenEmails || {};
  store._newlySeenEmails = store._newlySeenEmails || {};
  let budget = maxEmails || 10;   // new emails parsed per sync; the rest drain on later syncs (keeps total fetches inside Workers limits)
  for (const id of ids) {
    if (store.seenEmails[id]) continue;
    if (budget-- <= 0) break;
    const gm = await gmailMessage(token, id);
    if (!gm.text) { store.seenEmails[id] = 1; store._newlySeenEmails[id] = 1; continue; }
    const segs = await extractSegments(env, gm.text, gm.plus);
    if (segs === undefined) { out.failed++; continue; }   // extractor unavailable (no key / API down): leave unseen so a later sync retries
    store.seenEmails[id] = 1;
    store._newlySeenEmails[id] = 1;
    out.parsed++;
    // Hotels first, so a stay can create its trip and the flights/transfers in
    // the same email file straight into it instead of landing in "unfiled".
    segs.sort((a, b) => (b.type === "hotel" ? 1 : 0) - (a.type === "hotel" ? 1 : 0));
    const pending = [], dateless = [];
    let n = 0;
    for (const seg of segs) {
      seg.source = "gmail";
      if (!seg.conf) seg.conf = "mail:" + id + ":" + (n++);   // dedupe key even when no confirmation number exists
      const city = seg.city || ""; delete seg.city;   // trip-level info, not part of the segment shape
      if (!seg.start) { if (gm.plus) dateless.push({ seg, city }); continue; }
      const trip = await findTripForSeg(store, seg, city);
      if (trip) {
        addSegment(trip, seg, store);
        store._emailToTrips = store._emailToTrips || {};
        (store._emailToTrips[id] = store._emailToTrips[id] || []).push(trip.id);
        store._segEmailMap = store._segEmailMap || {};
        store._segEmailMap[seg.conf || (seg.type + "|" + seg.name + "|" + (seg.start || ""))] = id;
        out.filed++;
      }
      else if (seg.type === "hotel" && seg.end && seg.end > seg.start) {
        // A hotel stay with no covering trip IS a trip. Parking it in
        // "unfiled" purgatory was why forwarded bookings kept "never
        // arriving" - now the stay creates the trip itself (destination =
        // the hotel's city, dates = the stay) and syncs onward like any
        // hand-made trip (calendar block).
        const tid = uid();
        store.trips[tid] = { id: tid, from: "", to: city || seg.name || "Trip",
          start: seg.start, end: seg.end, label: "", notes: "", segments: [], updatedAt: Date.now() };
        addSegment(store.trips[tid], seg, store);
        out.filed++; out.tripsCreated = (out.tripsCreated || 0) + 1;
      } else pending.push({ seg, city });
    }
    // A forwarded return ticket IS a trip too: two or more uncovered flights in
    // one email span the trip, outbound arrival city is the destination.
    const legs = pending.filter((p) => p.seg.type === "flight");
    if (legs.length >= 2) {
      legs.sort((a, b) => (a.seg.start < b.seg.start ? -1 : 1));
      const tid = uid();
      store.trips[tid] = { id: tid, from: "", to: legs[0].city || legs[0].seg.name || "Trip",
        start: legs[0].seg.start, end: legs.map((p) => p.seg.end || p.seg.start).sort().pop(),
        label: "", notes: "", segments: [], updatedAt: Date.now() };
      for (const p of legs) { addSegment(store.trips[tid], p.seg, store); out.filed++; }
      out.tripsCreated = (out.tripsCreated || 0) + 1;
    }
    for (const p of pending.filter((x) => !(legs.length >= 2 && x.seg.type === "flight"))) {
      // parsed fine but no trip covers the date - keep a visible trace so
      // "why isn't my hotel showing" is answerable from Test connection
      store.unfiled = (store.unfiled || []).slice(-19);
      store.unfiled.push({ name: p.seg.name || "Booking", start: p.seg.start, end: p.seg.end || "", _emailId: id });
      out.unfiled++;
    }
    // Deliberate forwards without dates (a hotel's chat message, a note): file
    // by destination so the info still lands inside the right trip.
    for (const p of dateless) {
      const trip = await findTripByCity(store, p.city || p.seg.name);
      if (trip) {
        p.seg.start = trip.start;
        addSegment(trip, p.seg, store);
        const dKey = p.seg.conf || (p.seg.type + "|" + p.seg.name + "|" + (p.seg.start || ""));
        store._emailToTrips = store._emailToTrips || {};
        (store._emailToTrips[id] = store._emailToTrips[id] || []).push(trip.id);
        store._segEmailMap = store._segEmailMap || {};
        store._segEmailMap[dKey] = id;
        store._datelessSegSigs = store._datelessSegSigs || new Set();
        store._datelessSegSigs.add(dKey);
        out.filed++;
      }
      else { store.unfiled = (store.unfiled || []).slice(-19); store.unfiled.push({ name: p.seg.name || "Forwarded note", start: "", end: "", _emailId: id }); out.unfiled++; }
    }
  }
  store._fetchedEmailIds = ids;
  out.remaining = ids.filter((id) => !store.seenEmails[id]).length;
  return out;
}

// Universal LLM Config: supports Anthropic and any OpenAI-compatible base URL (Gemini, Groq, OpenAI, DeepSeek, etc.)
async function getLLMConfig(env, uid = "usr_admin") {
  // If specific tenant, check user:<uid>:llm_config first
  let userKvConfig = null;
  if (uid && uid !== "usr_admin") {
    try {
      const raw = await env.TRIPS.get("user:" + uid + ":llm_config");
      if (raw) userKvConfig = JSON.parse(raw);
    } catch(e) {}

    if (userKvConfig && userKvConfig.apiKey) {
      let provider = userKvConfig.provider || "openai";
      let baseUrl = userKvConfig.baseUrl || "";
      let model = userKvConfig.model || "";
      let fallbackModel = userKvConfig.fallbackModel || "";
      let apiKey = userKvConfig.apiKey;

      if (!baseUrl && provider !== "anthropic") {
        if (provider === "gemini") baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
        else if (provider === "groq") baseUrl = "https://api.groq.com/openai/v1";
        else if (provider === "deepseek") baseUrl = "https://api.deepseek.com/v1";
        else if (provider === "openai") baseUrl = "https://api.openai.com/v1";
      }
      if (!model) {
        if (provider === "anthropic") model = "claude-3-5-haiku-latest";
        else if (provider === "gemini") model = "gemini-2.0-flash";
        else if (provider === "groq") model = "qwen/qwen3.8-27b";
        else if (provider === "deepseek") model = "deepseek-chat";
        else model = "gpt-4o";
      }
      return {
        provider,
        baseUrl,
        apiKey,
        model,
        fallbackModel,
        source: "tenant"
      };
    }

    // Tenant has not configured their own key: check if shared_ai_pool is enabled in system:config
    const sysCfg = await getSystemConfig(env);
    if (!sysCfg.shared_ai_pool) {
      return {
        provider: "none",
        baseUrl: "",
        apiKey: "",
        model: "",
        fallbackModel: "",
        source: "none",
        byokRequired: true
      };
    }
  }

  if (env._llmConfig && env._llmConfigTs && (Date.now() - env._llmConfigTs < 15000)) return env._llmConfig;
  let kvConfig = null;
  try {
    const raw = await env.TRIPS.get("llm_config");
    if (raw) kvConfig = JSON.parse(raw);
  } catch (e) {}

  const envApiKey = env.LLM_API_KEY || env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || "";
  const envBaseUrl = env.LLM_BASE_URL || "";
  const envModel = env.LLM_MODEL || "";
  const envFallbackModel = env.LLM_FALLBACK_MODEL || "";
  const envProvider = env.LLM_PROVIDER || "";

  let apiKey = envApiKey || (kvConfig && kvConfig.apiKey) || (await env.TRIPS.get("anthropic_key")) || "";
  let baseUrl = envBaseUrl || (kvConfig && kvConfig.baseUrl) || "";
  let model = envModel || (kvConfig && kvConfig.model) || "";
  let fallbackModel = envFallbackModel || (kvConfig && kvConfig.fallbackModel) || "";
  let provider = envProvider || (kvConfig && kvConfig.provider) || "";

  // Infer provider if not specified
  if (!provider) {
    if (baseUrl.includes("generativelanguage.googleapis.com")) provider = "gemini";
    else if (baseUrl.includes("api.groq.com")) provider = "groq";
    else if (baseUrl.includes("api.deepseek.com")) provider = "deepseek";
    else if (apiKey.startsWith("sk-ant-") && !baseUrl) provider = "anthropic";
    else if (baseUrl || apiKey.startsWith("sk-")) provider = "openai";
    else provider = "anthropic";
  }

  // Sensible default primary models if user did not specify one
  if (!model) {
    if (provider === "anthropic") model = "claude-3-5-haiku-latest";
    else if (provider === "gemini") model = "gemini-2.0-flash";
    else if (provider === "groq") model = "qwen/qwen3.8-27b";
    else if (provider === "deepseek") model = "deepseek-chat";
    else model = "gpt-4o";
  }

  // Sensible default fallback model if user did not specify one
  if (!fallbackModel) {
    if (provider === "groq") fallbackModel = "openai/gpt-oss-120b";
    else if (provider === "gemini") fallbackModel = "gemini-1.5-flash";
    else if (provider === "openai") fallbackModel = "gpt-4o-mini";
    else if (provider === "anthropic") fallbackModel = "claude-3-5-haiku-latest";
  }

  // Default OpenAI-compatible base URLs
  if (!baseUrl && provider !== "anthropic") {
    if (provider === "gemini") baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
    else if (provider === "groq") baseUrl = "https://api.groq.com/openai/v1";
    else if (provider === "deepseek") baseUrl = "https://api.deepseek.com/v1";
    else if (provider === "openai") baseUrl = "https://api.openai.com/v1";
  }

  const source = (envApiKey || envBaseUrl || envModel || envFallbackModel) ? "secret" : (kvConfig || await env.TRIPS.get("anthropic_key")) ? "in-app" : "none";

  env._llmConfigTs = Date.now();
  return (env._llmConfig = { provider, baseUrl, apiKey, model, fallbackModel, source });
}

// Backward compatible alias
async function anthropicKey(env) {
  const llm = await getLLMConfig(env);
  return llm.apiKey;
}

// Resend Configuration and Sending Helper
async function getResendConfig(env) {
  if (env._resendConfig) return env._resendConfig;
  let kvConfig = null;
  try {
    const raw = await env.TRIPS.get("resend_config");
    if (raw) kvConfig = JSON.parse(raw);
  } catch (e) {}

  const apiKey = env.RESEND_API_KEY || (kvConfig && kvConfig.apiKey) || (await env.TRIPS.get("resend_key")) || "";
  const from = env.RESEND_FROM || (kvConfig && kvConfig.from) || (await env.TRIPS.get("resend_from")) || "888travel <onboarding@resend.dev>";
  const source = env.RESEND_API_KEY ? "secret" : (apiKey ? "in-app" : "none");

  return (env._resendConfig = { apiKey, from, source });
}

async function getResendKey(env) {
  const cfg = await getResendConfig(env);
  return cfg.apiKey;
}

function maskEmail(e) {
  if (!e || !e.includes("@")) return e || "";
  const parts = e.split("@");
  const name = parts[0];
  const dom = parts[1];
  const maskedName = name.length <= 2 ? name[0] + "***" : name.slice(0, 2) + "***" + name.slice(-1);
  return maskedName + "@" + dom;
}

async function sendEmailViaResend(env, { to, subject, html, text }) {
  const cfg = await getResendConfig(env);
  if (!cfg.apiKey) throw new Error("Resend API key not configured");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${cfg.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: cfg.from,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text: text || "",
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Resend API error (${res.status}): ${errText}`);
  }
  return await res.json();
}

// Live Taiwan Tourism Administration Open Data (media.taiwan.net.tw) — On-demand lightweight proxy with edge cache
function decodeTwHtml(s) {
  return String(s || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}
const TW_DATA_CODES = new Set(["Attraction", "Activity", "Trail", "Bicycle", "Restaurant", "Hotel", "TourismServiceSite"]);
async function taiwanTourismSearch({ type = "Attraction", q = "", sort = "id", dir = "descending", page = "1" } = {}) {
  const dc = TW_DATA_CODES.has(type) ? type : "Attraction";
  const srt = (sort === "time" || sort === "name" || sort === "id") ? sort : "id";
  const drc = (dir === "ascending" || dir === "descending") ? dir : "descending";
  const pg = Math.max(1, Math.min(50, parseInt(page, 10) || 1));
  const kw = String(q || "").trim().slice(0, 80);
  const targetUrl = "https://media.taiwan.net.tw/zh-tw/portal/travel?DataCode=" + encodeURIComponent(dc)
    + (kw ? "&Keyword=" + encodeURIComponent(kw) : "")
    + "&sort=" + srt + "&dir=" + drc + "&page=" + pg;
  try {
    const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
    const cacheReq = new Request("https://taiwan-open-cache.internal/list?" + new URLSearchParams({ dc, kw, srt, drc, pg: String(pg) }).toString());
    if (cache) {
      const hit = await cache.match(cacheReq);
      if (hit) return await hit.json();
    }
    const r = await fetch(targetUrl, { headers: { "User-Agent": "888travel/2.14.0" } });
    if (!r.ok) return { ok: false, error: "Taiwan Tourism Portal HTTP " + r.status };
    const html = await r.text();
    const items = [];
    const rx = /<a href="(\/zh-tw\/portal\/travel\/details\/([a-z0-9_]+))"[^>]*aria-label="查看 ([^"]+) 詳細資料[^"]*">([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = rx.exec(html)) && items.length < 24) {
      const href = m[1], id = m[2], ariaName = decodeTwHtml(m[3]), inner = m[4];
      const lis = [];
      const liRx = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      let lm;
      while ((lm = liRx.exec(inner))) {
        lis.push(decodeTwHtml(lm[1].replace(/<[^>]+>/g, "")));
      }
      const org = lis.length >= 3 ? lis[lis.length - 1] : "";
      items.push({
        id,
        name: ariaName || lis[1] || id,
        org,
        type: dc,
        detailUrl: "https://media.taiwan.net.tw" + href,
        jsonUrl: "https://media.taiwan.net.tw/zh-tw/portal/travel/json/" + id.toLowerCase()
      });
    }
    const payload = { ok: true, source: "交通部觀光署 Open Data", license: "政府資料開放授權條款 v1.0", type: dc, query: kw, page: pg, count: items.length, items };
    if (cache && items.length) {
      await cache.put(cacheReq, new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=1800" } })).catch(() => {});
    }
    return payload;
  } catch (e) {
    return { ok: false, error: "Failed to query Taiwan Tourism Open Data: " + (e.message || String(e)) };
  }
}
async function taiwanTourismDetail(id) {
  const cleanId = String(id || "").trim().toLowerCase();
  if (!/^[a-z0-9_]{4,80}$/.test(cleanId)) return { ok: false, status: 400, error: "Invalid Taiwan Tourism item id" };
  try {
    const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
    const cacheReq = new Request("https://taiwan-open-cache.internal/detail/" + cleanId);
    if (cache) {
      const hit = await cache.match(cacheReq);
      if (hit) return await hit.json();
    }
    const r = await fetch("https://media.taiwan.net.tw/zh-tw/portal/travel/json/" + encodeURIComponent(cleanId), { headers: { "User-Agent": "888travel/2.14.0" } });
    if (!r.ok) return { ok: false, status: r.status, error: "Detail HTTP " + r.status };
    const d = await r.json();
    const pa = d.PostalAddress || {};
    const address = [pa.City, pa.Town, pa.StreetAddress].filter(Boolean).join("");
    const tel = (Array.isArray(d.Telephones) && d.Telephones[0] && d.Telephones[0].Tel) ? d.Telephones[0].Tel : "";
    const images = (Array.isArray(d.Images) ? d.Images : []).map((im) => ({ name: im.Name || "", url: im.URL || "" })).filter((x) => /^https?:\/\//i.test(x.url));
    const name = d.AttractionName || d.ActivityName || d.TrailName || d.BicycleName || d.RestaurantName || d.HotelName || d.ServiceSiteName || d.Name || cleanId;
    const segType = cleanId.startsWith("trail_") || cleanId.startsWith("bicycle_") ? "hike" : (cleanId.startsWith("restaurant_") ? "restaurant" : (cleanId.startsWith("hotel_") ? "hotel" : "other"));
    const payload = {
      ok: true,
      id: cleanId,
      segType,
      name,
      description: String(d.Description || "").trim(),
      address,
      lat: typeof d.PositionLat === "number" ? d.PositionLat : null,
      lon: typeof d.PositionLon === "number" ? d.PositionLon : null,
      phone: tel,
      hours: String(d.ServiceTimeInfo || d.ActivityTimeInfo || "").trim(),
      fee: String(d.TicketInfo || d.FeeInfo || "").trim(),
      parking: String(d.ParkingInfo || "").trim(),
      traffic: String(d.TrafficInfo || "").trim(),
      website: String(d.WebsiteUrl || "").trim(),
      images,
      detailUrl: "https://media.taiwan.net.tw/zh-tw/portal/travel/details/" + cleanId,
      source: "交通部觀光署 Open Data"
    };
    if (cache) {
      await cache.put(cacheReq, new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" } })).catch(() => {});
    }
    return payload;
  } catch (e) {
    return { ok: false, status: 502, error: "Detail fetch failed: " + (e.message || String(e)) };
  }
}
async function taiwanMediaPhotos(q) {
  const kw = String(q || "").trim().slice(0, 80);
  if (!kw) return { ok: false, error: "Missing query parameter ?q=" };
  try {
    const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
    const cacheReq = new Request("https://taiwan-open-cache.internal/photo?" + new URLSearchParams({ kw }).toString());
    if (cache) {
      const hit = await cache.match(cacheReq);
      if (hit) return await hit.json();
    }
    const photos = [];
    const seen = new Set();
    const pushPhoto = (url, title) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      photos.push({ url, title: title || kw, source: "交通部觀光署開放圖庫" });
    };
    const [mediaRes, spotSearch] = await Promise.all([
      fetch("https://media.taiwan.net.tw/zh-tw/portal/media?DocType=8&Keyword=" + encodeURIComponent(kw), { headers: { "User-Agent": "888travel/2.14.0" } }).then((r) => r.ok ? r.text() : "").catch(() => ""),
      taiwanTourismSearch({ type: "Attraction", q: kw })
    ]);
    const covRx = /\/zh-tw\/portal\/media\/coverimage\/(\d+)/g;
    let cm;
    while ((cm = covRx.exec(mediaRes)) && photos.length < 6) {
      pushPhoto("https://media.taiwan.net.tw/zh-tw/portal/media/coverimage/" + cm[1], kw);
    }
    if (spotSearch && spotSearch.ok && Array.isArray(spotSearch.items)) {
      const topIds = spotSearch.items.slice(0, 4).map((x) => x.id);
      const dets = await Promise.all(topIds.map((id) => taiwanTourismDetail(id)));
      dets.forEach((d) => {
        if (d && d.ok && Array.isArray(d.images)) {
          d.images.forEach((im) => {
            if (photos.length < 10) pushPhoto(im.url, im.name || d.name);
          });
        }
      });
    }
    const payload = { ok: true, query: kw, count: photos.length, photos };
    if (cache && photos.length) {
      await cache.put(cacheReq, new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" } })).catch(() => {});
    }
    return payload;
  } catch (e) {
    return { ok: false, error: e.message || String(e), photos: [] };
  }
}

// Google Places API Configuration
async function getGooglePlacesConfig(env) {
  if (env._placesConfig) return env._placesConfig;
  const envKey = (env.GOOGLE_PLACES_API_KEY || "").trim();
  const kvKey = ((await env.TRIPS.get("google_places_key")) || "").trim();
  const apiKey = envKey || kvKey;
  const source = envKey ? "secret" : (kvKey ? "in-app" : "none");
  return (env._placesConfig = { apiKey, source, configured: Boolean(apiKey) });
}

async function searchGooglePlaces(env, query, lang = "zh-TW") {
  const places = await getGooglePlacesConfig(env);
  if (!places.apiKey) {
    return { ok: false, status: 400, error: "Google Places API 尚未設定 / Google Places API not configured" };
  }
  const q = (query || "").trim();
  if (!q) return { ok: false, status: 400, error: "搜尋關鍵字為必填 / Search query required" };

  try {
    const searchUrl = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(q)}&key=${places.apiKey}&language=${encodeURIComponent(lang)}`;
    const res = await fetch(searchUrl);
    if (!res.ok) {
      return { ok: false, status: res.status, error: `Google Places API 查詢失敗 (${res.status})` };
    }
    const data = await res.json();
    if (data.status === "REQUEST_DENIED") {
      return { ok: false, status: 403, error: `Google Places API 授權失敗: ${data.error_message || "API Key 無效或未開通 Places API"}` };
    }
    if (data.status !== "OK" && data.status !== "ZERO_RESULTS") {
      return { ok: false, status: 400, error: `Google Places API 異常: ${data.status} - ${data.error_message || ""}` };
    }

    const results = (data.results || []).slice(0, 5).map(p => ({
      placeId: p.place_id,
      name: p.name,
      address: p.formatted_address,
      rating: p.rating || null,
      userRatingsTotal: p.user_ratings_total || null,
      priceLevel: p.price_level !== undefined ? p.price_level : null,
      openNow: p.opening_hours ? p.opening_hours.open_now : null,
      types: p.types || [],
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.name || p.formatted_address || p.place_id || "Place")}&query_place_id=${encodeURIComponent(p.place_id || "")}`
    }));

    return { ok: true, results };
  } catch (err) {
    return { ok: false, status: 500, error: "連線至 Google Places 失敗: " + (err.message || String(err)) };
  }
}

async function getGooglePlaceDetails(env, placeId, lang = "zh-TW") {
  const places = await getGooglePlacesConfig(env);
  if (!places.apiKey) return { ok: false, status: 400, error: "Google Places API not configured" };
  const pid = (placeId || "").trim();
  if (!pid) return { ok: false, status: 400, error: "placeId required" };

  try {
    const detailUrl = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(pid)}&fields=name,formatted_address,rating,user_ratings_total,opening_hours,formatted_phone_number,website,url,price_level&key=${places.apiKey}&language=${encodeURIComponent(lang)}`;
    const res = await fetch(detailUrl);
    const data = await res.json();
    if (data.status !== "OK") {
      return { ok: false, status: 400, error: data.error_message || data.status };
    }
    const r = data.result || {};
    return {
      ok: true,
      place: {
        placeId: pid,
        name: r.name,
        address: r.formatted_address,
        rating: r.rating || null,
        userRatingsTotal: r.user_ratings_total || null,
        priceLevel: r.price_level,
        openNow: r.opening_hours ? r.opening_hours.open_now : null,
        weekdayText: r.opening_hours ? r.opening_hours.weekday_text : null,
        periods: r.opening_hours ? r.opening_hours.periods : null,
        phone: r.formatted_phone_number || null,
        website: r.website || null,
        mapsUrl: r.url || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(r.name || r.formatted_address || pid)}&query_place_id=${encodeURIComponent(pid)}`
      }
    };
  } catch (err) {
    return { ok: false, status: 500, error: "Details fetch failed: " + (err.message || String(err)) };
  }
}

async function dispatchAiChat(env, rawMessages, currentTripId = "", uid = "usr_admin") {
  const windowMessages = (Array.isArray(rawMessages) ? rawMessages : []).slice(-10);
  const messages = windowMessages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.trim() }));

  if (messages.length === 0) {
    return { ok: false, status: 400, error: "INVALID_REQUEST", message: "對話訊息不可為空 / Messages cannot be empty" };
  }

  const llm = await getLLMConfig(env, uid);
  if (llm.byokRequired || !llm.apiKey) {
    return {
      ok: false,
      status: 400,
      error: "NO_LLM_KEY",
      message: llm.byokRequired
        ? "為保護系統資源，新用戶需使用自有金鑰 (BYOK)。請前往「系統設定 ⚙️ ➔ AI 模型」配置您的專屬 API Key 後即可開始使用！"
        : "尚未設定 AI 語言模型金鑰，請前往「設定」配置 API Key。"
    };
  }

  const store = await loadStore(env, uid);
  const tripId = (currentTripId || "").trim();
  let tripContext = "";
  let activeTrip = null;

  if (tripId && store.trips[tripId]) {
    activeTrip = store.trips[tripId];

    // Clean and slim notes so giant URL dumps do not consume thousands of tokens
    let rawNotes = activeTrip.notes || "";
    let cleanNotes = rawNotes.replace(/https?:\/\/\S+/g, "").replace(/資料來源[：:]/g, "").replace(/\n{2,}/g, "\n").trim();
    if (cleanNotes.length > 350) {
      cleanNotes = cleanNotes.slice(0, 350) + "… (後續略)";
    }

    const activeIsUndecided = isUndecidedTrip(activeTrip);
    const activeDays = tripDayCount(activeTrip);
    const segSummary = (activeTrip.segments || [])
      .slice()
      .sort(segCmp)
      .slice(0, 25)
      .map((s) => {
        const whenStr = s.start ? s.start : (s.day ? ("Day " + s.day + (s.startTime ? " " + s.startTime : "")) : "未定時間");
        let line = `[${whenStr}] ${s.type || "other"}: ${s.name || "未命名"}`;
        if (s.gpx && s.gpx.distanceKm) {
          const durMin = Math.round(((s.gpx.movingSec || s.gpx.totalSec || s.gpx.estSec || 0)) / 60);
          const durStr = durMin ? `${Math.floor(durMin / 60)}h${durMin % 60}m` : "";
          line += ` [GPX: ${Number(s.gpx.distanceKm).toFixed(1)}km, +${Math.round(s.gpx.gainM || 0)}m/-${Math.round(s.gpx.lossM || 0)}m${s.gpx.maxEleM ? ", 最高" + Math.round(s.gpx.maxEleM) + "m" : ""}${durStr ? ", 路程" + durStr : ""}]`;
        }
        if (s.menu && Array.isArray(s.menu.items) && s.menu.items.length) {
          const pre = s.menu.items.filter((it) => (it.qty || 0) > 0);
          if (pre.length) {
            line += ` [預選點餐: ${pre.slice(0, 6).map((it) => `${it.name}x${it.qty}`).join("、")}]`;
          } else {
            line += ` [已收錄菜單 ${s.menu.items.length} 道]`;
          }
        }
        if (s.address) line += ` [地點: ${s.address.slice(0, 30)}]`;
        if (s.note) line += ` (${s.note.slice(0, 40)})`;
        if (s.fallback && s.fallback.name) line += ` [備案: ${s.fallback.name}]`;
        return line;
      })
      .join("\n");

    const linkSummary = (activeTrip.links || []).slice(0, 8)
      .map((l) => `  - ${l.title} (${l.category}): ${l.url}${l.summary ? " — " + l.summary.slice(0, 60) : ""}`)
      .join("\n");
    const fileSummary = (activeTrip.attachments || []).slice(0, 8)
      .map((a) => `  - ${a.name} (${a.kind})`)
      .join("\n");

    const dateDesc = activeIsUndecided
      ? `時間未定（草稿規劃：共 ${activeDays} 天行程${activeTrip.versionTag ? " · 版本：" + activeTrip.versionTag : ""}，尚未決定出發日）`
      : `${activeTrip.start} 至 ${activeTrip.end}（共 ${activeDays} 天）`;

    tripContext = `【目前討論中的行程 (Active Trip Context)】
- 行程 ID: ${activeTrip.id}
- 行程名稱: ${activeTrip.label || activeTrip.to}
- 目的地: ${activeTrip.to} (出發地: ${activeTrip.from || "未指定"})
- 日期區間: ${dateDesc}
- 時區: ${activeTrip.timezone || "未設定"}
- 概述/備註: ${cleanNotes || "無"}
- 目前已安排細項 (${(activeTrip.segments || []).length} 項):
${segSummary || "（目前尚無細項安排）"}${linkSummary ? `\n- 參考連結書籤:\n${linkSummary}` : ""}${fileSummary ? `\n- 已上傳旅遊檔案:\n${fileSummary}` : ""}`;
  } else {
    const upcoming = Object.values(store.trips)
      .slice()
      .sort(cmpTripsByDate)
      .slice(0, 10)
      .map((t) => {
        const dStr = isUndecidedTrip(t)
          ? `時間未定 (${tripDayCount(t)} 天版${t.versionTag ? " · " + t.versionTag : ""})`
          : `${t.start} ~ ${t.end}`;
        return `- [${t.id}] ${t.label || t.to} (${t.from || ""} ➔ ${t.to}) : ${dStr} [${(t.segments || []).length} 項細項]`;
      })
      .join("\n");
    tripContext = `【旅客目前行程清單總覽 (All Trips Overview)】
${upcoming || "（目前尚未建立任何行程）"}`;
  }

  const activeIsDraft = Boolean(activeTrip && isUndecidedTrip(activeTrip));
  const proposalTimeHint = activeIsDraft
    ? `    {
      "type": "restaurant",
      "name": "餐廳或景點名稱",
      "address": "地址或概略位置",
      "day": 1,
      "startTime": "12:00",
      "endTime": "13:30",
      "note": "此行程目前時間未定，請使用 day (1 ~ ${tripDayCount(activeTrip)}) 與 startTime/endTime (選填 HH:mm)",
      "fallback": {
        "name": "備案名稱 (例如客滿或雨天替代方案)",
        "address": "備案地址 (選填)",
        "note": "備案說明 (選填)"
      }
    }`
    : `    {
      "type": "restaurant",
      "name": "餐廳或景點名稱",
      "address": "地址或概略位置",
      "start": "YYYY-MM-DDTHH:mm:ss 或 YYYY-MM-DD",
      "end": "YYYY-MM-DDTHH:mm:ss 或 YYYY-MM-DD (選填)",
      "note": "簡短精闢的推薦理由或用餐/參觀重點",
      "fallback": {
        "name": "備案名稱 (例如客滿或雨天替代方案)",
        "address": "備案地址 (選填)",
        "note": "備案說明 (選填)"
      }
    }`;

  const sysPrompt = `你是一位專業、敏銳且細緻的個人旅遊規劃特助 (888travel Copilot)。
你的任務是協助旅客構思、討論與優化行程規劃（包含餐廳美食、飯店住宿、航班、鐵路、交通接駁、景點活動與雨天/客滿備案）。

${tripContext}

【原則與行為指引】
1. 回應親切自然、條理分明、具備專業旅遊洞察。建議應考慮當地的地理距離、營業時間、動線流暢度與時差/交通。
2. 支援 8 種細項規劃類別:
   - flight (✈️ 航班)
   - hotel (🏨 飯店住宿)
   - restaurant (🍽️ 餐廳美食)
   - rail (🚆 鐵路/新幹線/地鐵)
   - car (🚗 租車自駕)
   - ride (🚕 計程車/機場接送)
   - hike (🥾 登山健行/步道/GPX 路線)
   - other (📍 景點活動/展覽/會議)
3. 當你在對話中建議「具體的行程項目、餐廳預約、景點活動或交通」時，除了親切回應用戶外，請務必在回應結尾附上結構化提案區塊 (proposal block)。格式嚴格遵循：
:::proposal
{
  "action": "add_segments",
  "tripId": "${activeTrip ? activeTrip.id : ""}",
  "segments": [
${proposalTimeHint}
  ]
}
:::
4. 如果旅客只是閒聊、問一般天氣、問建議、或無具體要排入行程的項目，請正常文字回應，不要輸出 :::proposal 區塊。
5. 每次 proposal 的 segments 請控制在 1 ~ 4 個精選項目以內，質量重於數量。
6. 對於熱門餐廳或戶外行程，強烈建議主動規劃可行的 fallback (備案方案)。若同一時段有多家候選（例如「三選一」午餐或順遊多點導航），可在該 segment 附上 "spots": [{ "name": "店名", "address": "地址", "note": "特色備註" }]，讓旅客能直接一鍵各自導航。若用戶需要跨天／全天候備案（例如「D2 下雨且博物館休館改走第3方案」「D3 停飛延泊備案」「晴天主線/雨天備案」），可無限自訂 "route"（"sunny"、"rain"、"plan_a"、"plan_b"、"plan_c"、"backup" 或自訂名稱，留空代表共用核心項目），並可在 proposal 加上 "dayRoutes": { "YYYY-MM-DD": "route" } 單獨指定某天走哪一條路線，不會影響其他天；若是尚未決定日期的靈感清單，可加上 "unscheduled": true。
7. proposal 內的 JSON 必須是標準 JSON，請勿包含尾隨逗號或註解。`;

  function isDegeneratedRepetition(text) {
    if (!text || text.length < 100) return false;
    const norm = text.replace(/\s+/g, " ");
    const match = norm.match(/(.{8,80}?)\s*\1\s*\1\s*\1/);
    return Boolean(match);
  }

  async function callModel(targetModel) {
    if (!targetModel) return { ok: false, status: 400, error: "NO_MODEL", message: "未指定模型" };
    try {
      if (llm.provider === "anthropic" || (!llm.baseUrl && llm.apiKey.startsWith("sk-ant-"))) {
        const anthropicMsgs = [];
        for (const m of messages) {
          if (anthropicMsgs.length === 0 && m.role !== "user") continue;
          if (anthropicMsgs.length > 0 && anthropicMsgs[anthropicMsgs.length - 1].role === m.role) {
            anthropicMsgs[anthropicMsgs.length - 1].content += "\n\n" + m.content;
          } else {
            anthropicMsgs.push({ role: m.role, content: m.content });
          }
        }
        if (anthropicMsgs.length === 0) anthropicMsgs.push({ role: "user", content: "你好" });

        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": llm.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json"
          },
          body: JSON.stringify({
            model: targetModel,
            max_tokens: 2500,
            system: sysPrompt,
            messages: anthropicMsgs
          })
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          if (res.status === 429) return { ok: false, status: 429, error: "RATE_LIMITED", message: `AI 服務達到速率限制 (429) [${targetModel}]` };
          return { ok: false, status: res.status, error: "PROVIDER_ERROR", message: `Anthropic API 錯誤 (${res.status}) [${targetModel}]: ${errText.slice(0, 200)}` };
        }

        const data = await res.json();
        const replyText = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").trim();
        if (!replyText) {
          return { ok: false, status: 500, error: "EMPTY_REPLY", message: `模型 (${targetModel}) 未回傳文字內容` };
        }
        if (isDegeneratedRepetition(replyText)) {
          return { ok: false, status: 500, error: "REPETITION_DEGENERATION", message: `模型 (${targetModel}) 陷入重複迴圈退化` };
        }
        return { ok: true, replyText, model: targetModel };
      } else {
        const baseUrl = (llm.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
        const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
        const openAiMsgs = [{ role: "system", content: sysPrompt }, ...messages];

        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${llm.apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: targetModel,
            temperature: 0.4,
            max_tokens: 3500,
            messages: openAiMsgs
          })
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          if (res.status === 429) return { ok: false, status: 429, error: "RATE_LIMITED", message: `AI 服務達到速率限制 (429) [${targetModel}]` };
          return { ok: false, status: res.status, error: "PROVIDER_ERROR", message: `AI 服務錯誤 (${res.status}) [${targetModel}]: ${errText.slice(0, 200)}` };
        }

        const data = await res.json();
        const choice = data.choices && data.choices[0];
        const replyText = ((choice && choice.message && choice.message.content) || "").trim();

        if (!replyText && choice) {
          if (choice.finish_reason === "length" || (choice.message && choice.message.reasoning && !choice.message.content)) {
            return {
              ok: false,
              status: 400,
              error: "REASONING_TOKEN_LIMIT",
              message: `模型 (${targetModel}) 思考迴圈過長超出 Token 上限，未能產出內容`
            };
          }
          return {
            ok: false,
            status: 500,
            error: "EMPTY_REPLY",
            message: `模型 (${targetModel}) 未產生回覆內容`
          };
        }
        if (!replyText) {
          return { ok: false, status: 500, error: "EMPTY_REPLY", message: `模型 (${targetModel}) 回傳空字串` };
        }
        if (isDegeneratedRepetition(replyText)) {
          return {
            ok: false,
            status: 500,
            error: "REPETITION_DEGENERATION",
            message: `模型 (${targetModel}) 陷入重複迴圈退化`
          };
        }
        return { ok: true, replyText, model: targetModel };
      }
    } catch (err) {
      console.error(`AI chat error for ${targetModel}:`, err);
      return { ok: false, status: 500, error: "NETWORK_ERROR", message: `連線失敗 [${targetModel}]: ${err && err.message ? err.message : String(err)}` };
    }
  }

  const primaryModel = llm.model || (llm.provider === "groq" ? "qwen/qwen3.8-27b" : "gpt-4o");
  const fallbackModel = (llm.fallbackModel || "").trim();

  let primaryRes = await callModel(primaryModel);

  if (primaryRes.ok) {
    return {
      ok: true,
      reply: primaryRes.replyText,
      provider: llm.provider,
      model: primaryModel,
      fallbackUsed: false
    };
  }

  // Primary model failed. Check if fallback model is configured and different from primary
  if (fallbackModel && fallbackModel !== primaryModel) {
    console.warn(`[dispatchAiChat] Primary model '${primaryModel}' failed (${primaryRes.error}: ${primaryRes.message}). Attempting automatic fallback to '${fallbackModel}'...`);
    const fallbackRes = await callModel(fallbackModel);
    if (fallbackRes.ok) {
      console.log(`[dispatchAiChat] Successfully recovered via fallback model '${fallbackModel}'`);
      return {
        ok: true,
        reply: fallbackRes.replyText,
        provider: llm.provider,
        model: fallbackModel,
        primaryModel: primaryModel,
        fallbackUsed: true
      };
    }
    // Both failed
    console.error(`[dispatchAiChat] Fallback model '${fallbackModel}' also failed (${fallbackRes.error}: ${fallbackRes.message})`);
    return {
      ok: false,
      status: fallbackRes.status || primaryRes.status || 500,
      error: fallbackRes.error || primaryRes.error || "ALL_MODELS_FAILED",
      message: `主要模型 (${primaryModel}) 與備援模型 (${fallbackModel}) 均呼叫失敗：${primaryRes.message}；備援原因：${fallbackRes.message}`
    };
  }

  // No fallback model available, return primary failure
  return {
    ok: false,
    status: primaryRes.status || 500,
    error: primaryRes.error || "PROVIDER_ERROR",
    message: primaryRes.message || "連線 AI 服務失敗"
  };
}

// Returns an ARRAY of segment objects (a return ticket = one per flight, so
// nothing in the email is lost; empty = "this email is not a booking"), or
// undefined ("could not ask" - no key / API down; caller retries later).
async function extractSegments(env, emailText, deliberate) {
  const llm = await getLLMConfig(env);
  if (!llm.apiKey) return undefined;

  const sysInstruction = "You are an expert travel booking confirmation extractor. From the travel email provided, extract booking details and return ONLY a valid JSON array of objects conforming to this schema:\n"
    + '[{"type":"flight|hotel|car|ride|rail|restaurant|other","name":"","city":"","start":"YYYY-MM-DD","end":"YYYY-MM-DD","address":"","conf":"","note":""}].\n'
    + "Rules:\n"
    + "- Return ONLY the raw JSON array. Never wrap in markdown codeblocks (no ```json). No introductory or concluding text.\n"
    + "- One object per bookable item: a return ticket = one object per flight (outbound AND return), a hotel stay = ONE object for the whole stay. Max 5 objects.\n"
    + "- city = the destination city of the booking (for a flight: the arrival city).\n"
    + '- note = the ONE line a traveller needs at a glance: flights -> flight number, route and times incl. layovers (e.g. "TP1479 OPO-LIS 07:10 · LIS-GIG 09:55"); '
    + "hotels -> check-in time and any door/PIN/keyless entry code; transfers -> pickup time, meeting point, driver name/phone; restaurants/meetings -> time and who/what.\n"
    + (deliberate
      ? "- The traveller forwarded this email ON PURPOSE to file it into their travel app. Even if it is not a standard confirmation (a message from a hotel, an itinerary, a reminder), return one object with everything known: the venue/hotel name, city, any dates, and the useful details in note. Leave start/end empty rather than guessing. Return [] only if there is truly nothing travel-related.\n"
      : "- If it is not a real booking, return [].\n");

  const userPrompt = "Here is the email content to parse:\n\n" + emailText.slice(0, 8000);

  const primaryModel = llm.model || (llm.provider === "anthropic" ? "claude-haiku-4-5" : (llm.provider === "groq" ? "qwen/qwen3.8-27b" : "gpt-4o"));
  const fallbackModel = (llm.fallbackModel || "").trim();

  async function requestExtraction(targetModel) {
    if (!targetModel) return undefined;
    try {
      if (llm.provider === "anthropic" || (!llm.baseUrl && llm.apiKey.startsWith("sk-ant-"))) {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": llm.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json"
          },
          body: JSON.stringify({
            model: targetModel,
            max_tokens: 1000,
            messages: [{ role: "user", content: sysInstruction + "\n\n" + userPrompt }]
          })
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          console.error(`LLM Anthropic error (${res.status}) [${targetModel}]:`, errText);
          return undefined;
        }
        const data = await res.json();
        return (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").trim();
      } else {
        // OpenAI-compatible (Gemini via OpenAI-compat URL, Groq, OpenAI, DeepSeek, LocalAI, Ollama, etc.)
        const baseUrl = (llm.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
        const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${llm.apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: targetModel,
            temperature: 0.1,
            messages: [
              { role: "system", content: sysInstruction },
              { role: "user", content: userPrompt }
            ]
          })
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          console.error(`LLM OpenAI-compat error (${res.status}) [${targetModel}]:`, errText);
          return undefined;
        }
        const data = await res.json();
        return ((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
      }
    } catch (e) {
      console.error(`LLM execution error [${targetModel}]:`, e);
      return undefined;
    }
  }

  let rawContent = await requestExtraction(primaryModel);
  if ((rawContent === undefined || !rawContent) && fallbackModel && fallbackModel !== primaryModel) {
    console.warn(`[extractSegments] Primary model '${primaryModel}' failed or returned empty. Trying fallback model '${fallbackModel}'...`);
    rawContent = await requestExtraction(fallbackModel);
  }

  if (!rawContent) return [];

  let parsed;
  try {
    const cleaned = rawContent.replace(/```json\s*|```\s*/gi, "").trim();
    parsed = JSON.parse(cleaned);
  } catch (_) {
    const match = rawContent.match(/\[\s*\{[\s\S]*\}\s*\]/);
    if (match) {
      try { parsed = JSON.parse(match[0]); } catch (e) { return []; }
    } else {
      return [];
    }
  }

  const list = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).filter((o) => o && typeof o === "object");
  const dup = {};
  for (const o of list) {
    o.start = norm(o.start);
    o.end = norm(o.end);
    if (o.conf) {
      if (dup[o.conf]) o.conf = o.conf + "#" + (++dup[o.conf]);
      else dup[o.conf] = 1;
    }
  }
  return list;
}

/* --------------------------- Calendar write ---------------------------- */
// One tidy "Trip: X" event per trip, so the trip shows up on your calendar as a single block.

async function writeTripsToCalendar(store, env, opts) {
  const token = await googleToken(env);
  if (!token) return [];                                       // Google not connected yet
  const calId = env.GOOGLE_CALENDAR_ID || "primary";
  await drainCalendarDeleteQueue(env, token, calId);
  const liveStore = (opts && opts.useProvidedStore) ? store : await loadStore(env, "usr_admin");
  const createdCalIds = [];
  const buildCalBody = (trip) => ({
    summary: `Trip: ${trip.label || (trip.to || "Travel")}`,
    start: { date: trip.start },
    end: { date: addDay(trip.end) }, // all-day end is exclusive
    description: (trip.segments || []).map((s) => `${s.type}: ${s.name}`).join("\n"),
    extendedProperties: { private: { travelSyncTrip: trip.id } },
  });
  for (const t of Object.values(store.trips)) {
    const liveTrip = liveStore && liveStore.trips ? liveStore.trips[t.id] : null;
    if (!liveTrip || isUndecidedTrip(liveTrip) || !isDate(liveTrip.start) || !isDate(liveTrip.end) || (t.calEventId && liveTrip.calEventId !== t.calEventId)) continue;
    const body = buildCalBody(liveTrip);
    const origCalId = t.calEventId;
    const method = origCalId ? "PATCH" : "POST";
    const u = origCalId
      ? `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${origCalId}`
      : `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`;
    let res = await fetch(u, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if ((res.status === 404 || res.status === 410) && origCalId) {
      const freshStore = await loadStore(env, "usr_admin");
      const freshTrip = freshStore && freshStore.trips ? freshStore.trips[t.id] : null;
      const pendingDel = await env.TRIPS.get("cal_del:" + origCalId);
      if (!freshTrip || isUndecidedTrip(freshTrip) || !isDate(freshTrip.start) || !isDate(freshTrip.end) || freshTrip.calEventId !== origCalId || pendingDel) {
        continue;
      }
      delete t.calEventId;
      res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(buildCalBody(freshTrip)),
      });
    }
    if (res.ok) {
      const ev = await res.json();
      t.calEventId = ev.id;
      if (!origCalId || ev.id !== origCalId) createdCalIds.push({ tripId: t.id, calEventId: ev.id });
    }
  }
  return createdCalIds;
}

async function deleteCalendarEventOnGoogle(token, calId, calEventId) {
  try {
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(calEventId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` }
    });
    return res.ok || res.status === 404 || res.status === 410;
  } catch (e) { return false; }
}
async function rollbackCalendarQueueIfStillDated(env, uid, calEventId) {
  if (!calEventId) return;
  const fresh = await loadStore(env, uid || "usr_admin");
  const stillDated = Object.values((fresh && fresh.trips) || {}).some((t) => !isUndecidedTrip(t) && t.calEventId === calEventId);
  if (stillDated) await env.TRIPS.delete("cal_del:" + calEventId);
}
async function drainCalendarDeleteQueue(env, token, calId) {
  // Migrate legacy array queue BEFORE deleting it so interruptions never lose IDs.
  const raw = await env.TRIPS.get("cal_delete_queue");
  if (raw) {
    let list = [];
    try { list = JSON.parse(raw); } catch (e) { list = []; }
    if (Array.isArray(list) && list.length) {
      await Promise.all(list.filter(Boolean).map((evId) => queueCalendarDeleteBeforeSave(env, evId)));
    }
    await env.TRIPS.delete("cal_delete_queue");
  }

  const activeStore = await loadStore(env, "usr_admin");
  const liveCalIds = new Set(
    Object.values((activeStore && activeStore.trips) || {})
      .filter((t) => !isUndecidedTrip(t) && t.calEventId)
      .map((t) => t.calEventId)
  );

  let cursor;
  do {
    const listed = await env.TRIPS.list({ prefix: "cal_del:", ...(cursor ? { cursor } : {}) });
    for (const k of listed.keys || []) {
      const evId = k.name.slice("cal_del:".length);
      if (!evId) { await env.TRIPS.delete(k.name); continue; }
      let queuedAt = 0;
      try {
        const itemRaw = await env.TRIPS.get(k.name);
        if (itemRaw) queuedAt = Number(JSON.parse(itemRaw).queuedAt) || 0;
      } catch (e) {}
      if (liveCalIds.has(evId)) {
        // Wait past KV propagation window before assuming a store save failed; if recent, skip & keep entry.
        if (queuedAt && Date.now() - queuedAt > 60000) {
          await env.TRIPS.delete(k.name);
        }
        continue;
      }
      const ok = await deleteCalendarEventOnGoogle(token, calId, evId);
      if (ok) await env.TRIPS.delete(k.name);
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
}
async function queueCalendarDeleteBeforeSave(env, calEventId) {
  if (!calEventId) return;
  await env.TRIPS.put("cal_del:" + calEventId, JSON.stringify({ id: calEventId, queuedAt: Date.now() }));
}
async function deleteCalendarEventQueued(env, calEventId) {
  if (!calEventId) return;
  let token = "";
  try { token = await googleToken(env); } catch (e) { token = ""; }
  const calId = env.GOOGLE_CALENDAR_ID || "primary";
  if (token && await deleteCalendarEventOnGoogle(token, calId, calEventId)) {
    await env.TRIPS.delete("cal_del:" + calEventId);
    return;
  }
  await queueCalendarDeleteBeforeSave(env, calEventId);
}
// If you meant Calendly rather than Google Calendar, finish this and call it inside runSync.
// async function ingestFromCalendly(store, env) {
//   const res = await fetch("https://api.calendly.com/scheduled_events?user=YOUR_USER_URI",
//     { headers: { Authorization: `Bearer ${env.CALENDLY_TOKEN}` } });
//   const data = await res.json();
//   for (const ev of data.collection || []) { /* map ev to a segment, addSegment(trip, seg) */ }
// }

/* ------------------------------- helpers ------------------------------- */
// OAuth client: dashboard secrets win, else the pair saved in-app (KV).
async function googleClient(env) {
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) return { id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET };
  try {
    const kv = JSON.parse((await env.TRIPS.get("g_client")) || "null");
    if (kv && kv.id && kv.secret) return kv;
  } catch (e) {}
  return null;
}
async function googleToken(env) {
  if (env._gtok !== undefined) return env._gtok;               // one refresh per invocation
  const c = await googleClient(env);
  const refresh = env.GOOGLE_REFRESH_TOKEN || (await env.TRIPS.get("g_refresh")) || "";
  if (!c || !refresh) return (env._gtok = null);               // not connected: ingest steps no-op
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.id, client_secret: c.secret,
      refresh_token: refresh, grant_type: "refresh_token",
    }),
  });
  const d = await res.json();
  return (env._gtok = d.access_token || null);
}

// Fetch one email: readable text PLUS whether it was deliberately sent to the
// traveller's +trip address - those get the lenient extraction (a forwarded
// "the hotel sent you a message" still yields the hotel name and details).
async function gmailMessage(token, id) {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return { text: "", plus: false };
  const msg = await res.json();
  const heads = ((msg.payload && msg.payload.headers) || [])
    .filter((h) => /^(to|cc|bcc|delivered-to|x-forwarded-to|x-original-to)$/i.test(h.name || ""))
    .map((h) => h.value || "").join(" ");
  const plus = /\+trip@/i.test(heads);
  const parts = [], htmlParts = [];
  (function walk(p) {
    if (!p) return;
    if (p.mimeType === "text/plain" && p.body && p.body.data) parts.push(b64(p.body.data));
    else if (p.mimeType === "text/html" && p.body && p.body.data) htmlParts.push(b64(p.body.data));
    (p.parts || []).forEach(walk);
  })(msg.payload);
  if (parts.length) return { text: parts.join("\n"), plus };
  // Booking confirmations (and many forwards) are HTML-only - strip to text
  // instead of silently skipping them.
  if (htmlParts.length) return { text: htmlParts.join("\n")
    .replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim(), plus };
  return { text: "", plus };
}

function sanitizeGpxPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const num = (v, dec = 2) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    const f = Math.pow(10, dec);
    return Math.round(n * f) / f;
  };
  const tracksIn = Array.isArray(raw.tracks) ? raw.tracks : [];
  const tracks = [];
  let totalPts = 0;
  for (const seg of tracksIn) {
    if (!Array.isArray(seg) || seg.length === 0) continue;
    const cleanSeg = [];
    for (const pt of seg) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      if (totalPts >= 400) break;
      const lat = num(pt[0], 5), lon = num(pt[1], 5);
      if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      const ele = pt[2] !== null && pt[2] !== undefined ? num(pt[2], 1) : null;
      const distKm = pt[3] !== null && pt[3] !== undefined ? num(pt[3], 3) : 0;
      const timeSec = pt[4] !== null && pt[4] !== undefined ? Math.max(0, Math.round(Number(pt[4]) || 0)) : null;
      cleanSeg.push([lat, lon, ele, distKm, timeSec]);
      totalPts++;
    }
    if (cleanSeg.length) tracks.push(cleanSeg);
    if (totalPts >= 400) break;
  }
  const wptsIn = Array.isArray(raw.wpts) ? raw.wpts : [];
  const wpts = wptsIn.slice(0, 80).map((w) => {
    if (!w || typeof w !== "object") return null;
    const lat = num(w.lat, 5), lon = num(w.lon, 5);
    if (lat === null || lon === null) return null;
    const out = {
      name: String(w.name || "Waypoint").trim().slice(0, 80),
      lat,
      lon,
      ele: w.ele !== null && w.ele !== undefined ? num(w.ele, 1) : null,
      distKm: num(w.distKm, 2) || 0,
      gainM: Math.max(0, Math.round(Number(w.gainM) || 0)),
      lossM: Math.max(0, Math.round(Number(w.lossM) || 0)),
      cumSec: w.cumSec !== null && w.cumSec !== undefined ? Math.max(0, Math.round(Number(w.cumSec) || 0)) : null,
      estCumSec: Math.max(0, Math.round(Number(w.estCumSec) || 0))
    };
    if (w.auto) out.auto = true;
    return out;
  }).filter(Boolean);
  const b = raw.bounds && typeof raw.bounds === "object" ? {
    minLat: num(raw.bounds.minLat, 5),
    maxLat: num(raw.bounds.maxLat, 5),
    minLon: num(raw.bounds.minLon, 5),
    maxLon: num(raw.bounds.maxLon, 5)
  } : null;
  const out = {
    fileName: String(raw.fileName || "").trim().slice(0, 120),
    trackName: String(raw.trackName || "").trim().slice(0, 120),
    routeType: ["loop", "out_and_back", "point_to_point"].includes(raw.routeType) ? raw.routeType : "point_to_point",
    hasTimestamps: Boolean(raw.hasTimestamps),
    distanceKm: Math.max(0, num(raw.distanceKm, 2) || 0),
    gainM: Math.max(0, Math.round(Number(raw.gainM) || 0)),
    lossM: Math.max(0, Math.round(Number(raw.lossM) || 0)),
    minEleM: raw.minEleM !== null && raw.minEleM !== undefined ? Math.round(Number(raw.minEleM)) : null,
    maxEleM: raw.maxEleM !== null && raw.maxEleM !== undefined ? Math.round(Number(raw.maxEleM)) : null,
    startEleM: raw.startEleM !== null && raw.startEleM !== undefined ? Math.round(Number(raw.startEleM)) : null,
    endEleM: raw.endEleM !== null && raw.endEleM !== undefined ? Math.round(Number(raw.endEleM)) : null,
    recordedStart: raw.recordedStart ? String(raw.recordedStart).slice(0, 16) : "",
    recordedEnd: raw.recordedEnd ? String(raw.recordedEnd).slice(0, 16) : "",
    totalSec: Math.max(0, Math.round(Number(raw.totalSec) || 0)),
    movingSec: Math.max(0, Math.round(Number(raw.movingSec) || 0)),
    restSec: Math.max(0, Math.round(Number(raw.restSec) || 0)),
    estSec: Math.max(0, Math.round(Number(raw.estSec) || 0)),
    paceFactor: [0.75, 1, 1.25, 1.5].includes(Number(raw.paceFactor)) ? Number(raw.paceFactor) : 1,
    plannedStartTime: normTime(raw.plannedStartTime || ""),
    bounds: b && b.minLat !== null ? b : null,
    tracks,
    wpts
  };
  if (!out.tracks.length && !out.distanceKm) return null;
  const ef = calcGpxEffort(out);
  out.ep = ef.ep;
  if (ef.epPerHour !== null) out.epPerHour = ef.epPerHour;
  if (JSON.stringify(out).length > 260000) return null;
  return out;
}

function calcGpxEffort(g) {
  if (!g) return { ep: 0, epPerHour: null, durSec: 0 };
  const dist = Number(g.distanceKm) || 0;
  const gain = Number(g.gainM) || 0;
  const ep = Math.round((dist + gain / 100) * 10) / 10;
  const pace = Number(g.paceFactor) || 1;
  const est = Math.round((Number(g.estSec) || 0) * pace);
  const recSec = Number(g.totalSec || g.movingSec) || 0;
  const durSec = (g.hasTimestamps && recSec > 0) ? recSec : est;
  const epPerHour = (ep > 0 && durSec > 0) ? (Math.round((ep / (durSec / 3600)) * 10) / 10) : null;
  return { ep, epPerHour, durSec };
}

function sanitizeAttachmentRef(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  const name = String(raw.name || "").trim().slice(0, 160);
  if (!id || !name) return null;
  const allowedKinds = ["ticket", "pass", "gpx", "menu", "doc", "screenshot", "video", "audio", "other"];
  const kind = allowedKinds.includes(raw.kind) ? raw.kind : "other";
  const out = {
    id,
    name,
    mime: String(raw.mime || "application/octet-stream").trim().slice(0, 120),
    size: Math.max(0, Math.round(Number(raw.size) || 0)),
    kind,
    createdAt: Number(raw.createdAt) || Date.now()
  };
  if (raw.shareable !== undefined) out.shareable = Boolean(raw.shareable);
  if (raw.note) out.note = String(raw.note).trim().slice(0, 300);
  if (raw.extractedText) out.extractedText = String(raw.extractedText).trim().slice(0, 2000);
  return out;
}

function sanitizeAttachmentsList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = sanitizeAttachmentRef(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
}

function sanitizeLogEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text || "").trim().slice(0, 2000);
  const media = sanitizeAttachmentsList(raw.media || []);
  if (!text && !media.length) return null;
  const allowedTags = ["avoid", "tip", "highlight"];
  const tag = allowedTags.includes(raw.tag) ? raw.tag : "tip";
  const out = {
    id: String(raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || ("log_" + uid()),
    tag,
    text,
    shareable: raw.shareable !== false,
    media,
    createdAt: Number(raw.createdAt) || Date.now()
  };
  if (raw.sid) out.sid = String(raw.sid).trim().slice(0, 64);
  return out;
}

function sanitizeLogsList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = sanitizeLogEntry(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
    if (out.length >= 60) break;
  }
  return out;
}

function sanitizeLinkRef(raw) {
  if (!raw || typeof raw !== "object") return null;
  const urlStr = String(raw.url || "").trim();
  if (!/^https?:\/\/\S+/i.test(urlStr)) return null;
  const allowedCats = ["food", "hike", "stay", "transport", "guide", "shopping", "other"];
  const cat = allowedCats.includes(raw.category) ? raw.category : "other";
  return {
    id: String(raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || ("lnk_" + uid()),
    url: urlStr.slice(0, 1000),
    title: String(raw.title || urlStr).trim().slice(0, 180),
    category: cat,
    summary: raw.summary ? String(raw.summary).trim().slice(0, 500) : "",
    recommendedBy: raw.recommendedBy ? String(raw.recommendedBy).trim().slice(0, 80) : "",
    addedAt: Number(raw.addedAt) || Date.now()
  };
}

function sanitizeLinksList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = sanitizeLinkRef(item);
    if (!clean || seen.has(clean.url)) continue;
    seen.add(clean.url);
    out.push(clean);
    if (out.length >= 50) break;
  }
  return out;
}

function normRouteKey(r) {
  return String(r || "").trim().slice(0, 80);
}
function routeCls(r) {
  const k = normRouteKey(r).toLowerCase();
  if (k === "sunny" || k.includes("晴")) return "sunny";
  if (k === "rain" || k === "rainy" || k.includes("雨")) return "rain";
  return "";
}
function shareRouteLabel(r) {
  const k = normRouteKey(r);
  if (!k) return "";
  const low = k.toLowerCase();
  if (low === "sunny") return "☀️ 晴天主線";
  if (low === "rain" || low === "rainy") return "🌧️ 雨天備案";
  if (low === "plan_a") return "🧭 大路線 A";
  if (low === "plan_b") return "🧭 大路線 B";
  if (low === "plan_c") return "🧭 大路線 C";
  if (low === "backup") return "🛡️ 備用／突發應變";
  return (/^[\u2600-\u27BF\uD83C-\uDBFF]/.test(k) ? "" : "🧭 ") + k;
}
function collectTripRoutes(segs) {
  const seen = new Set();
  const list = [];
  for (const s of (segs || [])) {
    const r = normRouteKey(s && s.route);
    if (r && !seen.has(r)) { seen.add(r); list.push(r); }
  }
  const order = { sunny: 1, plan_a: 2, rain: 3, rainy: 3, plan_b: 4, plan_c: 5, backup: 6 };
  return list.sort((a, b) => {
    const oa = order[a.toLowerCase()] || 10, ob = order[b.toLowerCase()] || 10;
    return oa !== ob ? oa - ob : a.localeCompare(b);
  });
}
function normDayRouteKey(k, t) {
  const s = String(k || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^D?(\d+)$/i.exec(s);
  if (!m) return "";
  const dIdx = Math.max(1, parseInt(m[1], 10) || 1);
  if (t && !t.dateUndecided && isDate(t.start)) {
    return addDaysISO(t.start, dIdx - 1);
  }
  return "D" + dIdx;
}
function sanitizeDayRoutes(raw, t) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const nk = normDayRouteKey(k, t);
    const rv = normRouteKey(v);
    if (nk && rv) out[nk] = rv;
  }
  return out;
}

function repairMapsUrl(rawUrl, opts) {
  const o = opts || {};
  const rawAddr = String(o.address || "").trim();
  const urlM = rawAddr.match(/https?:\/\/\S+/);
  const addrText = rawAddr.replace(/https?:\/\/\S+/g, "").replace(/[-\u2013\u00b7|,\s]+$/, "").trim();
  const nameText = String(o.name || "").trim();
  const pidText = String(o.placeId || "").trim();
  const tracks = o.gpx && Array.isArray(o.gpx.tracks) ? o.gpx.tracks : null;
  const pt = (tracks && Array.isArray(tracks[0]) && Array.isArray(tracks[0][0]) && tracks[0][0].length >= 2) ? tracks[0][0] : null;
  const ptCoord = pt ? (pt[0] + "," + pt[1]) : "";
  const arrowM = addrText.match(/^(.+?)\s*(?:→|➜|->)\s*(.+)$/);
  const buildFallbackQuery = (preferCombine) => {
    const baseAddr = arrowM ? (nameText || arrowM[2].trim()) : addrText;
    const isSpecificAddr = Boolean(baseAddr && (/[0-9號街路巷弄段大道]/.test(baseAddr) || /\b(?:st|ave|rd|blvd|dori|ku|chome)\b/i.test(baseAddr)));
    if (isSpecificAddr) return baseAddr;
    if (preferCombine && nameText && baseAddr && !baseAddr.includes(nameText)) return nameText + " " + baseAddr;
    return baseAddr || ptCoord || nameText || pidText;
  };

  let u = String(rawUrl || "").trim();
  if (!u && urlM) u = urlM[0];
  if (u) {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(u) && /^(?:www\.|maps\.)?(?:google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl\/maps)(?:\/|\?|$)/i.test(u)) {
      u = "https://" + u;
    }
    if (!/^https?:\/\//i.test(u)) u = "";
  }
  if (u) {
    try {
      const parsed = new URL(u);
      const isGmapsHost = /(?:^|\.)google\.[a-z.]{2,}$/i.test(parsed.hostname);
      const isSearchPath = isGmapsHost && /^\/maps\/search\/?$/i.test(parsed.pathname);
      const isBareMapsWithPid = isGmapsHost && /^\/maps\/?$/i.test(parsed.pathname) && parsed.searchParams.has("query_place_id") && !parsed.searchParams.has("q") && !parsed.searchParams.has("query") && !parsed.searchParams.has("cid") && !parsed.searchParams.has("ll") && !parsed.searchParams.has("daddr");
      if (isSearchPath || isBareMapsWithPid) {
        if (isBareMapsWithPid) parsed.pathname = "/maps/search/";
        const qParam = (parsed.searchParams.get("query") || parsed.searchParams.get("q") || "").trim();
        const qpid = (parsed.searchParams.get("query_place_id") || "").trim() || pidText;
        if (!parsed.searchParams.get("api")) parsed.searchParams.set("api", "1");
        if (!qParam) {
          const fq = buildFallbackQuery(true) || qpid;
          if (fq) {
            parsed.searchParams.set("query", fq);
            parsed.searchParams.delete("q");
          } else {
            return "";
          }
        } else if (!parsed.searchParams.get("query") && parsed.searchParams.get("q")) {
          parsed.searchParams.set("query", qParam);
          parsed.searchParams.delete("q");
        }
        if (qpid && !parsed.searchParams.get("query_place_id")) {
          parsed.searchParams.set("query_place_id", qpid);
        }
        return parsed.toString();
      }
      return parsed.toString();
    } catch (e) {
      u = "";
    }
  }
  if (o.onlyNormalizeExisting) return "";
  if (arrowM && arrowM[1].trim() && arrowM[2].trim() && !pidText) {
    return "https://www.google.com/maps/dir/?api=1&origin=" + encodeURIComponent(arrowM[1].trim()) + "&destination=" + encodeURIComponent(arrowM[2].trim());
  }
  const q = buildFallbackQuery(Boolean(o.isSpot));
  if (!q && !pidText) return "";
  return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q || pidText) + (pidText ? ("&query_place_id=" + encodeURIComponent(pidText)) : "");
}

function repairSegmentMapsCopy(s) {
  if (!s || typeof s !== "object") return s;
  const out = { ...s };
  if (out.mapsUrl) {
    const fixed = repairMapsUrl(out.mapsUrl, { name: out.name, address: out.address, placeId: out.placeId, gpx: out.gpx, onlyNormalizeExisting: true });
    if (fixed) out.mapsUrl = fixed;
    else delete out.mapsUrl;
  }
  if (Array.isArray(out.spots)) {
    out.spots = out.spots.map((sp) => {
      if (!sp || typeof sp !== "object" || !sp.mapsUrl) return sp;
      const fixedSp = repairMapsUrl(sp.mapsUrl, { name: sp.name, address: sp.address, placeId: sp.placeId, isSpot: true, onlyNormalizeExisting: true });
      if (fixedSp) return { ...sp, mapsUrl: fixedSp };
      const c = { ...sp };
      delete c.mapsUrl;
      return c;
    });
  }
  if (out.fallback && typeof out.fallback === "object" && out.fallback.mapsUrl) {
    const fixedFb = repairMapsUrl(out.fallback.mapsUrl, { name: out.fallback.name, address: out.fallback.address, placeId: out.fallback.placeId, onlyNormalizeExisting: true });
    out.fallback = { ...out.fallback };
    if (fixedFb) out.fallback.mapsUrl = fixedFb;
    else delete out.fallback.mapsUrl;
  }
  return out;
}

function spotMapsUrl(sp) {
  if (!sp) return "";
  return repairMapsUrl(sp.mapsUrl, { name: sp.name, address: sp.address, placeId: sp.placeId, isSpot: true });
}

function sanitizeSpotsList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (let i = 0; i < arr.length && out.length < 20; i++) {
    const raw = arr[i];
    if (typeof raw === "string") {
      const txt = raw.trim().slice(0, 200);
      if (txt) out.push({ name: txt });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    let name = String(raw.name || raw.label || raw.title || "").trim().slice(0, 160);
    let address = String(raw.address || raw.addr || raw.location || "").trim().slice(0, 280);
    const placeId = raw.placeId ? String(raw.placeId).trim().slice(0, 160) : "";
    let rawMapsUrl = (raw.mapsUrl && /^(?:https?:\/\/|(?:www\.|maps\.)?(?:google\.|maps\.app\.goo\.gl|goo\.gl\/maps))/i.test(String(raw.mapsUrl).trim())) ? String(raw.mapsUrl).trim().slice(0, 600) : "";
    if (!rawMapsUrl && /^https?:\/\/\S+$/i.test(address)) {
      rawMapsUrl = address;
      address = "";
    }
    const mapsUrl = rawMapsUrl ? repairMapsUrl(rawMapsUrl, { name, address, placeId, isSpot: true, onlyNormalizeExisting: true }).slice(0, 600) : "";
    if (!name) name = address || mapsUrl;
    if (!name) continue;
    const item = { name };
    if (address) item.address = address;
    if (mapsUrl) item.mapsUrl = mapsUrl;
    const note = String(raw.note || raw.desc || "").trim().slice(0, 240);
    if (note) item.note = note;
    if (placeId) item.placeId = placeId;
    if (raw.rating !== undefined && raw.rating !== null && Number.isFinite(Number(raw.rating))) {
      item.rating = Math.round(Number(raw.rating) * 10) / 10;
    }
    out.push(item);
  }
  return out;
}

function sanitizeMenuPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const itemsIn = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  for (let i = 0; i < itemsIn.length && items.length < 120; i++) {
    const it = itemsIn[i];
    if (!it || typeof it !== "object") continue;
    const name = String(it.name || it.originalName || "").trim().slice(0, 160);
    if (!name) continue;
    const pNum = (it.price !== null && it.price !== undefined && it.price !== "" && Number.isFinite(Number(it.price)))
      ? Math.max(0, Math.round(Number(it.price) * 100) / 100)
      : null;
    const item = {
      id: String(it.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || ("mi_" + (items.length + 1) + "_" + randHex(3)),
      name,
      originalName: it.originalName ? String(it.originalName).trim().slice(0, 160) : "",
      category: it.category ? String(it.category).trim().slice(0, 60) : "",
      price: pNum,
      priceText: it.priceText ? String(it.priceText).trim().slice(0, 40) : "",
      recommended: Boolean(it.recommended),
      dietary: Array.isArray(it.dietary) ? it.dietary.map((d) => String(d).trim().slice(0, 30)).filter(Boolean).slice(0, 8) : [],
      note: it.note ? String(it.note).trim().slice(0, 240) : "",
      qty: Math.max(0, Math.min(99, Math.round(Number(it.qty) || 0))),
      forWhom: it.forWhom ? String(it.forWhom).trim().slice(0, 80) : ""
    };
    items.push(item);
  }
  const sourceUrl = (raw.sourceUrl && /^https?:\/\/\S+/i.test(String(raw.sourceUrl).trim())) ? String(raw.sourceUrl).trim().slice(0, 600) : "";
  if (!items.length && !sourceUrl) return null;
  return {
    currency: String(raw.currency || "").trim().toUpperCase().slice(0, 8),
    sourceUrl,
    updatedAt: Number(raw.updatedAt) || Date.now(),
    items
  };
}

function normDeadlineType(raw) {
  const k = String(raw || "").trim().toLowerCase();
  if (["lottery", "cancel", "payment", "checkin", "apply", "doc", "custom"].includes(k)) return k;
  if (k.includes("抽")) return "lottery";
  if (k.includes("退") || k.includes("取")) return "cancel";
  if (k.includes("付") || k.includes("款") || k.includes("扣")) return "payment";
  if (k.includes("報到") || k.includes("登機")) return "checkin";
  if (k.includes("證") || k.includes("簽")) return "doc";
  return "custom";
}

function sanitizeDeadlineItem(raw, idx = 0) {
  if (!raw || typeof raw !== "object") return null;
  const atRaw = String(raw.at || raw.date || raw.dueDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(atRaw)) return null;
  const did = String(raw.did || raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || ("dl_" + (idx + 1) + "_" + randHex(3));
  const out = {
    did,
    type: normDeadlineType(raw.type),
    at: atRaw.slice(0, 16),
    done: Boolean(raw.done)
  };
  const note = String(raw.note || raw.title || raw.label || "").trim().slice(0, 240);
  if (note) out.note = note;
  return out;
}

function sanitizeDeadlinesList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [], seen = {};
  for (let i = 0; i < arr.length && out.length < 50; i++) {
    const it = sanitizeDeadlineItem(arr[i], i);
    if (!it || seen[it.did]) continue;
    seen[it.did] = 1;
    out.push(it);
  }
  return out;
}

function normTripTravelers(v) {
  const n = parseInt(v, 10);
  return (Number.isFinite(n) && n >= 1) ? Math.min(99, n) : 0;
}
function normTripBudget(v) {
  if (v === undefined || v === null || v === "") return null;
  const cleaned = String(v).replace(/,/g, "").trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return (Number.isFinite(n) && n >= 0) ? Math.round(n * 100) / 100 : null;
}
function normPaymentMethod(v, cashOnlyFlag) {
  if (cashOnlyFlag === true) return "cash_only";
  const s = String(v || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!s || s === "any" || s === "none") return "any";
  if (s === "cash" || s === "cash_only" || s === "cashonly") return "cash_only";
  if (s === "card" || s === "credit" || s === "credit_card") return "card";
  if (s === "mobile" || s === "apple_pay" || s === "line_pay" || s === "ic") return "mobile";
  if (s === "transfer" || s === "bank" || s === "wire") return "transfer";
  return "any";
}
function sanitizeCostPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const amountNum = Number(raw.amount);
  const paidNum = Number(raw.paidAmount);
  const hasAmt = raw.amount !== undefined && raw.amount !== null && raw.amount !== "" && Number.isFinite(amountNum) && amountNum >= 0;
  const hasPaid = raw.paidAmount !== undefined && raw.paidAmount !== null && raw.paidAmount !== "" && Number.isFinite(paidNum) && paidNum >= 0;
  const paxRaw = parseInt(raw.pax ?? raw.people ?? raw.travelers, 10);
  const hasPax = Number.isFinite(paxRaw) && paxRaw >= 1;
  const pax = hasPax ? Math.min(99, paxRaw) : 0;
  const ppInput = raw.perPerson !== undefined ? raw.perPerson : (raw.per_person !== undefined ? raw.per_person : raw.unitAmount);
  const ppNum = Number(ppInput);
  const hasPerPerson = ppInput !== undefined && ppInput !== null && ppInput !== "" && Number.isFinite(ppNum) && ppNum >= 0;
  const perPerson = hasPerPerson ? Math.round(ppNum * 100) / 100 : null;
  const paymentMethod = normPaymentMethod(raw.paymentMethod, raw.cashOnly);
  if (!hasAmt && !hasPaid && !hasPerPerson && paymentMethod === "any") return null;
  const usePerPersonTotal = hasPerPerson && perPerson > 0 && (!hasAmt || amountNum === 0);
  const amount = usePerPersonTotal ? Math.round(perPerson * (pax || 1) * 100) / 100 : (hasAmt ? Math.round(amountNum * 100) / 100 : (hasPerPerson ? Math.round(perPerson * (pax || 1) * 100) / 100 : 0));
  let paidAmount = hasPaid ? Math.round(paidNum * 100) / 100 : 0;
  let status = String(raw.status || "").trim().toLowerCase();
  if (!["unpaid", "deposit", "paid", "refunded"].includes(status)) {
    if (amount > 0 && paidAmount >= amount) status = "paid";
    else if (paidAmount > 0) status = "deposit";
    else status = "unpaid";
  }
  if (status === "paid" && !hasPaid && amount > 0) paidAmount = amount;
  const currency = String(raw.currency || "TWD").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "TWD";
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.dueDate || "").trim()) ? String(raw.dueDate).trim() : "";
  const note = String(raw.note || "").trim().slice(0, 160);
  const out = { amount, paidAmount, currency, status };
  if (paymentMethod !== "any") out.paymentMethod = paymentMethod;
  if (pax >= 1) out.pax = pax;
  if (perPerson !== null) out.perPerson = perPerson;
  if (dueDate) out.dueDate = dueDate;
  if (note) out.note = note;
  return out;
}

function computeTripCostSummary(t, opts = {}) {
  const travelers = normTripTravelers(t && (t.travelers ?? t.pax));
  const tripBudget = normTripBudget(t && t.budget);
  const tripCurrency = (t && t.currency ? String(t.currency).trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) : "") || "TWD";
  const byCurrency = {};
  const cashOnlyByCurrency = {};
  const days = {};
  const cashOnlySegments = [];
  let unpaidCount = 0;
  let cashOnlyCount = 0;
  const undecided = Boolean(t && isUndecidedTrip(t));
  const drMap = sanitizeDayRoutes(t && t.dayRoutes, t);
  const forcedRoute = opts && opts.route ? normRouteKey(opts.route) : "";
  const globalActive = normRouteKey(t && t.activeRoute);
  const segList = (t && Array.isArray(t.segments) ? t.segments : []).slice().sort(segCmp);

  const dayMap = new Map();
  const tbdItems = [];
  for (const s of segList) {
    if (!s || typeof s !== "object") continue;
    const isUnsched = Boolean(s.unscheduled === true || (!undecided && !String(s.start || "").trim()) || (undecided && !(parseInt(s.day, 10) >= 1)));
    if (isUnsched) { tbdItems.push(s); continue; }
    let dk = "";
    if (undecided) dk = "D" + Math.max(1, parseInt(s.day, 10) || 1);
    else if (s.start && /^\d{4}-\d{2}-\d{2}/.test(String(s.start))) dk = String(s.start).slice(0, 10);
    else dk = "undated";
    if (!dayMap.has(dk)) dayMap.set(dk, []);
    dayMap.get(dk).push(s);
  }

  const pickActiveDaySegs = (arr, effR) => {
    if (effR !== "all") {
      return arr.filter((s) => {
        const sr = normRouteKey(s.route);
        return !sr || sr === effR;
      });
    }
    const winMin = (s) => {
      const st = String(s.start || "").trim(), en = String(s.end || "").trim();
      let sM = null, eM = null;
      if (st.length > 10 && st[10] === "T") sM = parseInt(st.slice(11, 13), 10) * 60 + parseInt(st.slice(14, 16), 10);
      else if (/^\d{2}:\d{2}/.test(String(s.startTime || ""))) sM = parseInt(s.startTime.slice(0, 2), 10) * 60 + parseInt(s.startTime.slice(3, 5), 10);
      if (en.length > 10 && en[10] === "T") eM = parseInt(en.slice(11, 13), 10) * 60 + parseInt(en.slice(14, 16), 10);
      else if (/^\d{2}:\d{2}/.test(String(s.endTime || ""))) eM = parseInt(s.endTime.slice(0, 2), 10) * 60 + parseInt(s.endTime.slice(3, 5), 10);
      if (sM === null || !Number.isFinite(sM)) return null;
      if (eM === null || !Number.isFinite(eM) || eM <= sM) eM = sM + 30;
      return { sM, eM };
    };
    const picked = [];
    let cur = null;
    const flush = () => {
      if (!cur) return;
      const rKeys = [];
      for (const item of cur.items) {
        const k = normRouteKey(item.route) || "__core__";
        if (!rKeys.includes(k)) rKeys.push(k);
      }
      if (rKeys.length <= 1) picked.push(...cur.items);
      else {
        const chosenRk = rKeys.includes("__core__") ? "__core__" : (rKeys.includes("sunny") ? "sunny" : (rKeys.includes("plan_a") ? "plan_a" : rKeys[0]));
        for (const item of cur.items) {
          const k = normRouteKey(item.route) || "__core__";
          if (k === chosenRk) picked.push(item);
        }
      }
      cur = null;
    };
    for (const s of arr) {
      const w = winMin(s);
      if (!w) { flush(); picked.push(s); }
      else if (!cur) cur = { sM: w.sM, eM: w.eM, items: [s] };
      else if (w.sM < cur.eM) { cur.eM = Math.max(cur.eM, w.eM); cur.items.push(s); }
      else { flush(); cur = { sM: w.sM, eM: w.eM, items: [s] }; }
    }
    flush();
    return picked;
  };

  const accBucket = (targetMap, c) => {
    const cur = c.currency || "TWD";
    if (!targetMap[cur]) targetMap[cur] = { currency: cur, total: 0, paid: 0, remaining: 0, refunded: 0, cashOnlyTotal: 0, cashOnlyCount: 0, count: 0 };
    const b = targetMap[cur];
    b.count += 1;
    if (c.status === "refunded") {
      b.refunded = Math.round((b.refunded + c.amount) * 100) / 100;
      return { rem: 0, cashDue: 0, needsCash: false };
    }
    b.total = Math.round((b.total + c.amount) * 100) / 100;
    const paid = Math.min(c.amount || c.paidAmount, c.status === "paid" ? Math.max(c.amount, c.paidAmount) : c.paidAmount);
    b.paid = Math.round((b.paid + paid) * 100) / 100;
    const rem = Math.max(0, Math.round((c.amount - paid) * 100) / 100);
    b.remaining = Math.round((b.remaining + rem) * 100) / 100;
    const cashDue = (c.status === "paid") ? 0 : (c.amount > 0 ? rem : 0);
    const needsCash = c.paymentMethod === "cash_only" && c.status !== "paid" && (c.amount === 0 || cashDue > 0);
    if (needsCash) {
      b.cashOnlyCount += 1;
      if (cashDue > 0) b.cashOnlyTotal = Math.round((b.cashOnlyTotal + cashDue) * 100) / 100;
    }
    return { rem, cashDue, needsCash };
  };

  for (const [dk, arr] of dayMap.entries()) {
    let dayNum = 0;
    if (undecided && /^D(\d+)$/.test(dk)) dayNum = parseInt(dk.slice(1), 10) || 0;
    else if (!undecided && /^\d{4}-\d{2}-\d{2}$/.test(dk) && t && t.start && /^\d{4}-\d{2}-\d{2}$/.test(t.start)) {
      dayNum = Math.max(1, dayCountISO(t.start, dk));
    }
    const effR = forcedRoute || drMap[dk] || (dayNum ? drMap["D" + dayNum] : "") || globalActive || "all";
    const activeDaySegs = pickActiveDaySegs(arr, effR);
    const dayCur = {};
    let dayCashCnt = 0;
    const dayCashSegs = [];
    for (const s of activeDaySegs) {
      if (!s || !s.cost) continue;
      const c = sanitizeCostPayload(s.cost);
      if (!c) continue;
      const hasMonetary = c.amount > 0 || c.paidAmount > 0;
      let cashDue = 0;
      let needsCash = c.paymentMethod === "cash_only" && c.status !== "refunded" && c.status !== "paid" && c.amount === 0;
      if (hasMonetary) {
        const res = accBucket(byCurrency, c);
        accBucket(dayCur, c);
        if (res.rem > 0 && c.status !== "paid") unpaidCount += 1;
        cashDue = res.cashDue;
        needsCash = res.needsCash;
      }
      if (needsCash) {
        cashOnlyCount += 1;
        dayCashCnt += 1;
        const cashEntry = { sid: s.sid || "", dayKey: dk, name: s.name || "", amount: cashDue, currency: c.currency };
        cashOnlySegments.push(cashEntry);
        dayCashSegs.push(cashEntry);
        if (cashDue > 0) {
          cashOnlyByCurrency[c.currency] = Math.round(((cashOnlyByCurrency[c.currency] || 0) + cashDue) * 100) / 100;
        }
      }
    }
    if (Object.keys(dayCur).length || dayCashCnt > 0) {
      days[dk] = {
        byCurrency: dayCur,
        cashOnlyCount: dayCashCnt,
        cashOnlySegments: dayCashSegs,
        hasCosts: Object.keys(dayCur).length > 0
      };
    }
  }

  for (const b of Object.values(byCurrency)) {
    if (travelers > 1) b.perPersonTotal = Math.round((b.total / travelers) * 100) / 100;
    if (tripBudget !== null && b.currency === tripCurrency) {
      b.budget = tripBudget;
      b.budgetRemaining = Math.round((tripBudget - b.total) * 100) / 100;
    }
  }

  return {
    byCurrency,
    cashOnlyByCurrency,
    cashOnlyCount,
    cashOnlySegments,
    days,
    unpaidCount,
    hasCosts: Object.keys(byCurrency).length > 0,
    hasCashOnly: cashOnlyCount > 0,
    ...(travelers > 0 ? { travelers } : {}),
    ...(tripBudget !== null ? { budget: tripBudget, budgetCurrency: tripCurrency } : {})
  };
}

function sanitizeDocumentsList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [], seen = {};
  for (let i = 0; i < arr.length && out.length < 40; i++) {
    const raw = arr[i];
    if (!raw || typeof raw !== "object") continue;
    const label = String(raw.label || raw.name || "").trim().slice(0, 100);
    const expiresAt = String(raw.expiresAt || "").trim();
    if (!label || !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) continue;
    const type = ["passport", "driver_license", "idp", "insurance", "membership", "other"].includes(raw.type) ? raw.type : "other";
    const id = String(raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || ("doc_" + (out.length + 1) + "_" + randHex(3));
    if (seen[id]) continue;
    seen[id] = 1;
    const item = { id, type, label, expiresAt };
    const num = String(raw.number || "").trim().slice(0, 40);
    const note = String(raw.note || "").trim().slice(0, 160);
    if (num) item.number = num;
    if (note) item.note = note;
    out.push(item);
  }
  return out;
}

function sanitizePackingList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [], seen = {};
  for (let i = 0; i < arr.length && out.length < 150; i++) {
    const raw = arr[i];
    if (typeof raw === "string") {
      const nm = raw.trim().slice(0, 100);
      if (nm) out.push({ id: "pk_" + (out.length + 1) + "_" + randHex(2), name: nm, checked: false });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const name = String(raw.name || "").trim().slice(0, 100);
    if (!name) continue;
    const id = String(raw.id || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || ("pk_" + (out.length + 1) + "_" + randHex(2));
    if (seen[id]) continue;
    seen[id] = 1;
    const it = { id, name, checked: Boolean(raw.checked) };
    const cat = String(raw.category || "").trim().slice(0, 40);
    if (cat) it.category = cat;
    out.push(it);
  }
  return out;
}

function normLiveStatus(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return (s === "done" || s === "skipped") ? s : "";
}

function diffDaysISO(fromIso, toIso) {
  if (!fromIso || !toIso || !isDate(fromIso.slice(0, 10)) || !isDate(toIso.slice(0, 10))) return 0;
  const a = new Date(fromIso.slice(0, 10) + "T12:00:00Z").getTime();
  const b = new Date(toIso.slice(0, 10) + "T12:00:00Z").getTime();
  return Math.round((b - a) / 86400000);
}

function addMonthsISO(iso, months) {
  if (!isDate(iso)) return "";
  const [y, m, d] = iso.split("-").map((n) => parseInt(n, 10));
  const dt = new Date(Date.UTC(y, (m - 1) + months, 1));
  const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, lastDay));
  return dt.toISOString().slice(0, 10);
}

const TW_IATA_SET = new Set(["TPE", "TSA", "RMQ", "KHH", "TTT", "HUN", "KNH", "MZG", "LZN", "MFK", "GNI", "KYD", "CYI", "TNN", "PIF"]);
const TW_NAME_RE = /(台灣|臺灣|台北|臺北|新北|桃園|新竹|苗栗|台中|臺中|彰化|南投|雲林|嘉義|台南|臺南|高雄|屏東|宜蘭|花蓮|台東|臺東|澎湖|金門|馬祖|日月潭|阿里山|清境|溪頭|太魯閣|墾丁|九份|蘭嶼|綠島|小琉球|合歡山|玉山|雪山|北大武|眠月線|taiwan|taipei|kaohsiung|taichung|tainan|hualien|taitung|nantou|chiayi|pingtung|yilan)/i;
function isTaiwanPlace(raw) {
  const s = String(raw || "").trim();
  if (!s) return false;
  if (TW_IATA_SET.has(s.toUpperCase())) return true;
  return TW_NAME_RE.test(s);
}
const INTL_NAME_RE = /(tokyo|osaka|kyoto|fukuoka|sapporo|hokkaido|okinawa|seoul|busan|bangkok|chiang mai|singapore|hong kong|macau|london|paris|new york|los angeles|san francisco|sydney|melbourne|zurich|munich|vienna|rome|milan|barcelona|madrid|lisbon|porto|東京|大阪|京都|福岡|札幌|北海道|沖繩|那霸|首爾|釜山|曼谷|清邁|新加坡|香港|澳門|倫敦|巴黎|紐約|洛杉磯|舊金山|雪梨|墨爾本|瑞士|蘇黎世|慕尼黑|維也納|羅馬|米蘭|巴塞隆納|里斯本|波多)/i;
function isInternationalTrip(t) {
  if (!t) return false;
  const tz = String(t.timezone || "").trim();
  if (tz && tz !== "Asia/Taipei") return true;
  const to = String(t.to || "").trim();
  const from = String(t.from || "").trim();
  if (to && isTaiwanPlace(to)) return false;
  if (INTL_NAME_RE.test(to)) return true;
  if (from && isTaiwanPlace(from) && to && !isTaiwanPlace(to)) return true;
  if (/^[A-Z]{3}$/i.test(to) && !TW_IATA_SET.has(to.toUpperCase())) return true;
  return false;
}

function taipeiTodayISO() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

function collectAllDeadlines(store, opts = {}) {
  const days = Math.max(1, Math.min(365, parseInt(opts.days, 10) || 30));
  const includeDone = Boolean(opts.includeDone);
  const filterTripId = String(opts.tripId || "").trim();
  const todayIso = opts.todayIso || taipeiTodayISO();
  const items = [];
  const trips = Object.values((store && store.trips) || {});
  const docs = sanitizeDocumentsList((store && store.documents) || []);

  const pushItem = (rec) => {
    if (filterTripId && rec.tripId !== filterTripId) return;
    if (!includeDone && rec.done) return;
    const daysLeft = diffDaysISO(todayIso, rec.at.slice(0, 10));
    if (daysLeft > days && !rec.alwaysShow) return;
    items.push({
      ...rec,
      daysLeft,
      overdue: !rec.done && daysLeft < 0
    });
  };

  for (const t of trips) {
    const tName = t.label || t.to || t.id;
    for (const dl of sanitizeDeadlinesList(t.deadlines)) {
      pushItem({
        did: dl.did,
        source: "trip",
        tripId: t.id,
        tripLabel: tName,
        sid: "",
        segName: "",
        type: dl.type,
        at: dl.at,
        note: dl.note || "",
        done: Boolean(dl.done)
      });
    }
    for (const s of (t.segments || [])) {
      for (const dl of sanitizeDeadlinesList(s.deadlines)) {
        pushItem({
          did: dl.did,
          source: "segment",
          tripId: t.id,
          tripLabel: tName,
          sid: s.sid,
          segName: s.name || "",
          type: dl.type,
          at: dl.at,
          note: dl.note || "",
          done: Boolean(dl.done)
        });
      }
      if (s.cost) {
        const c = sanitizeCostPayload(s.cost);
        if (c && c.dueDate && c.status !== "paid" && c.status !== "refunded") {
          const rem = Math.max(0, Math.round((c.amount - c.paidAmount) * 100) / 100);
          if (rem > 0) {
            pushItem({
              did: "cost_" + t.id + "_" + s.sid,
              source: "cost",
              tripId: t.id,
              tripLabel: tName,
              sid: s.sid,
              segName: s.name || "",
              type: "payment",
              at: c.dueDate,
              note: `待付 ${c.currency} ${rem}` + (c.note ? ` · ${c.note}` : ""),
              done: false,
              readonly: true
            });
          }
        }
      }
    }
    // Document validity warnings bound to upcoming trips
    const tripEndOrStart = t.end || t.start || "";
    if (!isUndecidedTrip(t) && isDate(tripEndOrStart) && tripEndOrStart >= todayIso) {
      const intl = isInternationalTrip(t);
      const hasCar = (t.segments || []).some((s) => s && s.type === "car");
      for (const doc of docs) {
        if (intl && doc.type === "passport") {
          const needUntil = addMonthsISO(tripEndOrStart, 6);
          if (doc.expiresAt < needUntil) {
            pushItem({
              did: "doc_pp_" + doc.id + "_" + t.id,
              docId: doc.id,
              source: "document",
              tripId: t.id,
              tripLabel: tName,
              sid: "",
              segName: doc.label,
              type: "doc",
              at: t.start || tripEndOrStart,
              note: `${doc.label} 效期 (${doc.expiresAt}) 不足返國後 6 個月 (需至 ${needUntil})`,
              done: false,
              readonly: true,
              alwaysShow: true
            });
          }
        }
        if (hasCar && (doc.type === "driver_license" || doc.type === "idp") && doc.expiresAt < tripEndOrStart) {
          pushItem({
            did: "doc_dl_" + doc.id + "_" + t.id,
            docId: doc.id,
            source: "document",
            tripId: t.id,
            tripLabel: tName,
            sid: "",
            segName: doc.label,
            type: "doc",
            at: t.start || tripEndOrStart,
            note: `${doc.label} 效期 (${doc.expiresAt}) 未涵蓋租車日期 (${tripEndOrStart})`,
            done: false,
            readonly: true,
            alwaysShow: true
          });
        }
      }
    }
  }

  if (!filterTripId) {
    for (const doc of docs) {
      const dl = diffDaysISO(todayIso, doc.expiresAt);
      if (dl <= Math.max(days, 90)) {
        pushItem({
          did: "doc_exp_" + doc.id,
          docId: doc.id,
          source: "document",
          tripId: "",
          tripLabel: "證件效期",
          sid: "",
          segName: doc.label,
          type: "doc",
          at: doc.expiresAt,
          note: `${doc.label}` + (doc.number ? ` (${doc.number})` : "") + " 即將到期",
          done: false,
          readonly: true,
          alwaysShow: true
        });
      }
    }
  }

  items.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    return a.at < b.at ? -1 : (a.at > b.at ? 1 : 0);
  });
  return items;
}

function tzOffsetMinAtDate(dateIso, tz) {
  try {
    const dt = new Date(dateIso + "T12:00:00Z");
    const utc = new Date(dt.toLocaleString("en-US", { timeZone: "UTC" }));
    const loc = new Date(dt.toLocaleString("en-US", { timeZone: tz || "Asia/Taipei" }));
    return Math.round((loc - utc) / 60000);
  } catch (e) {
    return 480;
  }
}

function solarSunsetMinutes(lat, lon, dateIso, tz) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !isDate(dateIso)) return null;
  const dt = new Date(dateIso + "T12:00:00Z");
  const startYear = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const doy = Math.floor((dt - startYear) / 86400000) + 1;
  const gamma = (2 * Math.PI / 365) * (doy - 1);
  const eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma) - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma));
  const decl = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma) - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma) - 0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma);
  const latRad = lat * Math.PI / 180;
  const zenith = 90.833 * Math.PI / 180;
  const cosHa = Math.cos(zenith) / (Math.cos(latRad) * Math.cos(decl)) - Math.tan(latRad) * Math.tan(decl);
  if (cosHa > 1 || cosHa < -1) return null;
  const haDeg = Math.acos(cosHa) * 180 / Math.PI;
  const utcMin = 720 - 4 * (lon - haDeg) - eqtime;
  const tzMin = (typeof tz === "number" && Number.isFinite(tz)) ? tz : tzOffsetMinAtDate(dateIso, tz);
  return Math.round(((utcMin + tzMin) % 1440 + 1440) % 1440);
}

function fmtMinutesClock(m) {
  const mm = ((Math.round(m) % 1440) + 1440) % 1440;
  return String(Math.floor(mm / 60)).padStart(2, "0") + ":" + String(mm % 60).padStart(2, "0");
}

function parseClockMinutes(str) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(str || "").trim());
  if (!m) return null;
  const hh = parseInt(m[1], 10), mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function haversineKmServer(lat1, lon1, lat2, lon2) {
  const R = 6371, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function validateTripItinerary(t, documents, env, opts = {}) {
  const issues = [];
  if (!t) return issues;
  const undecided = isUndecidedTrip(t);
  const routeFilter = normRouteKey(opts && opts.route);
  const dayRoutes = (t.dayRoutes && typeof t.dayRoutes === "object") ? t.dayRoutes : {};
  const globalActiveRoute = normRouteKey(t.activeRoute);
  const isFixedTransit = (s) => Boolean(s && (s.type === "flight" || s.type === "rail"));
  const plusDaysIso = (iso, n) => {
    if (!isDate(iso)) return "";
    const d = new Date(iso + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const segDayKey = (s) => undecided ? (s.day ? "D" + s.day : "") : (s.start ? s.start.slice(0, 10) : "");
  const cleanRouteK = (v) => { const r = normRouteKey(v); return (!r || r === "all" || r === "__all_raw__" || r === "__perday__") ? "" : r; };
  const effectiveRouteForDay = (dk) => {
    if (routeFilter && routeFilter !== "__perday__") return cleanRouteK(routeFilter);
    if (dk && dayRoutes[dk]) return cleanRouteK(dayRoutes[dk]);
    if (!undecided && dk && isDate(t.start)) {
      const dNum = dayCountISO(t.start, dk);
      if (dNum >= 1 && dayRoutes["D" + dNum]) return cleanRouteK(dayRoutes["D" + dNum]);
    }
    return cleanRouteK(globalActiveRoute);
  };
  const segs = (t.segments || []).filter((s) => {
    if (!s || s.unscheduled) return false;
    const dk = segDayKey(s);
    const effR = effectiveRouteForDay(dk);
    if (effR) {
      const sr = normRouteKey(s.route);
      return !sr || sr === effR;
    }
    return true;
  }).slice().sort(segCmp);
  const tz = String(t.timezone || "").trim();
  const routesCompatible = (a, b, dk) => {
    const effR = effectiveRouteForDay(dk);
    const ra = normRouteKey(a && a.route), rb = normRouteKey(b && b.route);
    if (effR) return (!ra || ra === effR) && (!rb || rb === effR);
    if (ra && rb) return ra === rb;
    if (!ra && !rb) return true;
    const untagged = ra ? b : a;
    return isFixedTransit(untagged);
  };
  const segTimes = (s) => {
    const st = undecided ? normTime(s.startTime) : (s.start && s.start.length > 10 ? s.start.slice(11, 16) : normTime(s.startTime));
    const endSameDay = Boolean(s.end && s.start && s.end.slice(0, 10) === s.start.slice(0, 10));
    const etSameDay = undecided ? normTime(s.endTime) : (s.end && s.end.length > 10 && endSameDay ? s.end.slice(11, 16) : "");
    const sm = parseClockMinutes(st);
    let em = parseClockMinutes(etSameDay);
    let nextDayEm = null;
    if (!undecided && s.end && s.start && s.end.length > 10 && s.end.slice(0, 10) > s.start.slice(0, 10) && sm !== null) {
      const nextIso = plusDaysIso(s.start.slice(0, 10), 1);
      if (s.end.slice(0, 10) === nextIso) {
        const endM = parseClockMinutes(s.end.slice(11, 16));
        em = 1440;
        if (endM !== null && endM > 0) nextDayEm = endM;
      } else {
        em = 1440;
      }
    } else if (sm !== null && em !== null && em < sm) {
      // Midnight-crossing HH:mm -> e.g. 22:00 - 02:00
      nextDayEm = em;
      em = 1440;
    } else if (sm !== null && em === null) {
      const durMin = s.gpx ? Math.round(((s.gpx.hasTimestamps ? (s.gpx.totalSec || s.gpx.movingSec) : (s.gpx.estSec * (s.gpx.paceFactor || 1))) || 0) / 60) : (s.type === "flight" ? 120 : 60);
      if (durMin > 0) {
        if (sm + durMin > 1440) {
          nextDayEm = (sm + durMin) - 1440;
          em = 1440;
        } else {
          em = sm + durMin;
        }
      }
    }
    return { sm, em, st, et: etSameDay, nextDayEm };
  };
  const segCoord = (s) => {
    const pt = s && s.gpx && Array.isArray(s.gpx.tracks) && s.gpx.tracks[0] && s.gpx.tracks[0][0];
    if (Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) return { lat: pt[0], lon: pt[1] };
    const m = /(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/.exec(String((s && s.address) || ""));
    if (m) return { lat: parseFloat(m[1]), lon: parseFloat(m[2]) };
    return null;
  };

  // 1. Hotel window sanity & double booking (dated + undecided drafts, including 1-night defaults)
  const hotels = segs.filter((s) => s.type === "hotel" && (undecided ? s.day : s.start));
  for (let i = 0; i < hotels.length; i++) {
    const h = hotels[i];
    if (undecided) {
      if (h.endDay && h.day && h.endDay < h.day) {
        issues.push({ code: "hotel_window", severity: "error", sid: h.sid, name: h.name, message: "住宿退房天數早於入住天數" });
      }
    } else if (h.end && h.start && h.end.slice(0, 10) < h.start.slice(0, 10)) {
      issues.push({ code: "hotel_window", severity: "error", sid: h.sid, name: h.name, message: "住宿退房日期早於入住日期" });
    }
    for (let j = i + 1; j < hotels.length; j++) {
      const h2 = hotels[j];
      const dk1 = segDayKey(h);
      if (!routesCompatible(h, h2, dk1)) continue;
      if (undecided) {
        const d1s = Number(h.day), d1e = Number(h.endDay) > d1s ? Number(h.endDay) : d1s + 1;
        const d2s = Number(h2.day), d2e = Number(h2.endDay) > d2s ? Number(h2.endDay) : d2s + 1;
        if (d1s < d2e && d2s < d1e) {
          issues.push({ code: "hotel_overlap", severity: "warn", sid: h2.sid, name: `${h.name} / ${h2.name}`, message: `第 ${d2s} 天重複住宿` });
        }
      } else {
        const s1 = h.start.slice(0, 10);
        const e1Raw = (h.end || "").slice(0, 10);
        const e1 = (e1Raw && e1Raw > s1) ? e1Raw : plusDaysIso(s1, 1);
        const s2 = h2.start.slice(0, 10);
        const e2Raw = (h2.end || "").slice(0, 10);
        const e2 = (e2Raw && e2Raw > s2) ? e2Raw : plusDaysIso(s2, 1);
        if (s1 < e2 && s2 < e1) {
          issues.push({ code: "hotel_overlap", severity: "warn", sid: h2.sid, name: `${h.name} / ${h2.name}`, message: `同晚重複住宿 (${s2})` });
        }
      }
    }
  }

  // 2. Group by day for overlap & consecutive tight transfer checks (supports overnight spillover)
  const byDay = new Map();
  const pushDayEntry = (dk, s, sm, em, isContinuation = false) => {
    if (!dk || sm === null || em === null || em <= sm) return;
    if (!byDay.has(dk)) byDay.set(dk, []);
    byDay.get(dk).push({ s, sm, em, isContinuation });
  };
  for (const s of segs) {
    if (s.type === "hotel") continue; // hotel stay spans don't block daytime activities
    const dk = segDayKey(s);
    if (!dk) continue;
    const tm = segTimes(s);
    pushDayEntry(dk, s, tm.sm, tm.em, false);
    if (tm.nextDayEm) {
      const nextDk = undecided ? ("D" + ((parseInt(dk.slice(1), 10) || 0) + 1)) : plusDaysIso(dk, 1);
      pushDayEntry(nextDk, s, 0, tm.nextDayEm, true);
    }
  }
  for (const [dk, entries] of byDay.entries()) {
    entries.sort((x, y) => x.sm - y.sm || x.em - y.em);
    for (let i = 0; i < entries.length; i++) {
      const ea = entries[i], a = ea.s;
      let checkedNextTransfer = false;
      for (let j = i + 1; j < entries.length; j++) {
        const eb = entries[j], b = eb.s;
        if (a.sid && b.sid && a.sid === b.sid) continue;
        if (!routesCompatible(a, b, dk)) continue;
        const routeTag = normRouteKey(a.route) || normRouteKey(b.route) || "";
        if (ea.sm < eb.em && eb.sm < ea.em) {
          issues.push({
            code: "time_overlap",
            severity: "error",
            day: dk,
            route: routeTag,
            sid: b.sid,
            name: `${a.name} ↔ ${b.name}`,
            message: `${dk}${routeTag ? ` [${routeTag}]` : ""} 時段重疊 (${fmtMinutesClock(ea.sm)}–${fmtMinutesClock(ea.em)} vs ${fmtMinutesClock(eb.sm)}–${fmtMinutesClock(eb.em)})`
          });
        } else if (!checkedNextTransfer && ea.em <= eb.sm) {
          checkedNextTransfer = true;
          if (isFixedTransit(a) || isFixedTransit(b)) continue; // single-point coords on flights/rail misrepresent origin vs destination
          const ca = segCoord(a), cb = segCoord(b);
          if (ca && cb) {
            const distKm = haversineKmServer(ca.lat, ca.lon, cb.lat, cb.lon);
            const gapMin = eb.sm - ea.em;
            const needMin = Math.round((distKm / 55) * 60 + 15);
            if (distKm >= 15 && gapMin < needMin) {
              issues.push({
                code: "tight_transfer",
                severity: "warn",
                day: dk,
                route: routeTag,
                sid: b.sid,
                name: `${a.name} → ${b.name}`,
                message: `兩點直線距離約 ${distKm.toFixed(1)} km，間隔僅 ${gapMin} 分（預估需 ${needMin} 分以上）`
              });
            }
          }
        }
      }
    }
  }

  // 3. GPX Sunset / Darkness risk check
  for (const s of segs) {
    if (s.type !== "hike" || !s.gpx) continue;
    const g = s.gpx;
    const minLonB = g.bounds ? (g.bounds.minLon !== undefined ? g.bounds.minLon : g.bounds.minLng) : null;
    const maxLonB = g.bounds ? (g.bounds.maxLon !== undefined ? g.bounds.maxLon : g.bounds.maxLng) : null;
    const c = segCoord(s) || (g.bounds && Number.isFinite(g.bounds.minLat) && Number.isFinite(minLonB)
      ? { lat: (g.bounds.minLat + g.bounds.maxLat) / 2, lon: (minLonB + maxLonB) / 2 }
      : null);
    const dateIso = (!undecided && s.start && isDate(s.start.slice(0, 10))) ? s.start.slice(0, 10) : (isDate(t.start) ? t.start : "");
    if (!c || !dateIso) continue;
    const inferredTz = tz || (isTaiwanPlace(t.to || t.from) ? "Asia/Taipei" : Math.round(c.lon / 15) * 60);
    const sunsetMin = solarSunsetMinutes(c.lat, c.lon, dateIso, inferredTz);
    if (sunsetMin === null) continue;
    const stMin = parseClockMinutes(segTimes(s).st || g.plannedStartTime || "06:00");
    const durSec = g.hasTimestamps ? (g.totalSec || g.movingSec || 0) : Math.round((g.estSec || 0) * (g.paceFactor || 1));
    if (stMin !== null && durSec > 0) {
      const endMin = stMin + Math.round(durSec / 60);
      if (endMin >= sunsetMin - 30) {
        issues.push({
          code: "gpx_sunset",
          severity: endMin >= sunsetMin ? "error" : "warn",
          day: dateIso,
          sid: s.sid,
          name: s.name,
          message: `預估 ${fmtMinutesClock(endMin)} 完成（當地日落約 ${fmtMinutesClock(sunsetMin)}），${endMin >= sunsetMin ? "將摸黑下山，請務必提早起登或備妥頭燈" : "接近黃昏，建議攜帶頭燈並保留緩衝"}`
        });
      }
    }
  }

  // 4. Document validity warnings on this trip
  const docs = sanitizeDocumentsList(documents || []);
  const tripEndOrStart = t.end || t.start || "";
  if (!undecided && isDate(tripEndOrStart)) {
    const intl = isInternationalTrip(t);
    const hasCar = segs.some((s) => s.type === "car");
    for (const doc of docs) {
      if (intl && doc.type === "passport" && doc.expiresAt < addMonthsISO(tripEndOrStart, 6)) {
        issues.push({ code: "doc_expiry", severity: "error", name: doc.label, message: `護照 (${doc.expiresAt}) 效期不足返國後 6 個月` });
      }
      if (hasCar && (doc.type === "driver_license" || doc.type === "idp") && doc.expiresAt < tripEndOrStart) {
        issues.push({ code: "doc_expiry", severity: "error", name: doc.label, message: `${doc.label} (${doc.expiresAt}) 未涵蓋租車日期` });
      }
    }
  }

  // 5. Optional on-demand Google Places opening hours check (only when explicitly requested)
  if (opts.checkPlaces && env) {
    const allPlaceSegs = segs.filter((s) => s.placeId && !undecided && s.start && isDate(s.start.slice(0, 10)));
    const placeSegs = allPlaceSegs.slice(0, 6);
    if (allPlaceSegs.length > 6) {
      issues.push({ code: "places_truncated", severity: "warn", name: "Places 營業檢查", message: `僅查核前 6 個已綁定 Places 地點（共 ${allPlaceSegs.length} 個）` });
    }
    let placeErrWarned = false;
    for (const s of placeSegs) {
      const det = await getGooglePlaceDetails(env, s.placeId, "zh-TW");
      if (!det.ok) {
        if (!placeErrWarned) {
          placeErrWarned = true;
          issues.push({ code: "places_unavailable", severity: "warn", sid: s.sid, name: s.name, message: `Google Places 營業時間查詢失敗（${det.error || "API 未設定或限流"}）` });
        }
        continue;
      }
      if (!det.place || !Array.isArray(det.place.periods)) continue;
      const dateStr = s.start.slice(0, 10);
      const dow = new Date(dateStr + "T12:00:00Z").getUTCDay();
      const prevDow = (dow + 6) % 7;
      const periods = det.place.periods;
      const is247 = periods.length === 1 && periods[0].open && periods[0].open.day === 0 && periods[0].open.time === "0000" && !periods[0].close;
      if (is247) continue;
      const openToday = periods.filter((p) => p && p.open && p.open.day === dow);
      const spilloverFromYesterday = periods.filter((p) => p && p.open && p.open.day === prevDow && p.close && p.close.day === dow);
      if (!openToday.length && !spilloverFromYesterday.length) {
        issues.push({ code: "closed_day", severity: "error", day: dateStr, sid: s.sid, name: s.name, message: `${dateStr} 該地點可能公休` });
        continue;
      }
      const stMin = segTimes(s).sm;
      if (stMin !== null) {
        const matchesToday = openToday.some((p) => {
          const om = parseInt(p.open.time.slice(0, 2), 10) * 60 + parseInt(p.open.time.slice(2, 4), 10);
          let cm = 1440;
          if (p.close) {
            const cRaw = parseInt(p.close.time.slice(0, 2), 10) * 60 + parseInt(p.close.time.slice(2, 4), 10);
            cm = (p.close.day !== dow) ? (cRaw + 1440) : cRaw;
          }
          return stMin >= om && stMin <= cm;
        });
        const matchesPrev = spilloverFromYesterday.some((p) => {
          const cRaw = parseInt(p.close.time.slice(0, 2), 10) * 60 + parseInt(p.close.time.slice(2, 4), 10);
          return stMin <= cRaw;
        });
        if (!matchesToday && !matchesPrev) {
          issues.push({ code: "outside_hours", severity: "warn", day: dateStr, sid: s.sid, name: s.name, message: `安排時間 (${fmtMinutesClock(stMin)}) 可能不在該店營業時間內` });
        }
      }
    }
  }
  return issues;
}

function cloneTripAsTemplate(src, customLabel, versionTag) {
  const newId = uid();
  const baseTrip = JSON.parse(JSON.stringify(src));
  const days = tripDayCount(baseTrip);
  convertTripToUndecided(baseTrip, days);
  baseTrip.id = newId;
  const lbl = customLabel ? String(customLabel).trim() : "";
  baseTrip.label = lbl || ((src.label || src.to || "Trip") + " (範本)");
  if (versionTag !== undefined && String(versionTag).trim()) baseTrip.versionTag = String(versionTag).trim().slice(0, 40);
  delete baseTrip.calEventId;
  delete baseTrip.shareToken;
  delete baseTrip.shareOpts;
  baseTrip.deadlines = [];
  baseTrip.logs = [];
  baseTrip.attachments = (Array.isArray(baseTrip.attachments) ? baseTrip.attachments : []).filter((a) => a && a.kind !== "ticket" && a.kind !== "pass");
  baseTrip.segments = (baseTrip.segments || []).map((s) => {
    s.sid = uid();
    s.conf = "man:" + s.sid;
    s.source = "manual";
    delete s.liveStatus;
    delete s.actualAt;
    delete s.deadlines;
    delete s.origStart;
    delete s.origEnd;
    if (Array.isArray(s.attachments)) {
      s.attachments = s.attachments.filter((a) => a && a.kind !== "ticket" && a.kind !== "pass");
      if (!s.attachments.length) delete s.attachments;
    }
    if (s.cost) {
      delete s.cost.dueDate;
      s.cost.paidAmount = 0;
      if (s.cost.status !== "refunded") s.cost.status = "unpaid";
    }
    return s;
  });
  if (Array.isArray(baseTrip.packing)) {
    baseTrip.packing = baseTrip.packing.map((p) => ({ ...p, checked: false }));
  }
  baseTrip.updatedAt = Date.now();
  return baseTrip;
}

function uint8ToBase64(u8) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToUint8(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isPublicHttpUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localhost")) return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:127.") || h.startsWith("::ffff:10.") || h.startsWith("::ffff:192.168.")) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function parseGpxXmlServer(xmlText, fileName = "route.gpx", tz = "Asia/Taipei") {
  if (!xmlText || typeof xmlText !== "string") throw new Error("Empty GPX XML");
  const unescapeXml = (s) => decodeHtmlEntities(s).trim();
  const tagText = (xml, tag) => {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i").exec(xml || "");
    return m ? unescapeXml(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")) : "";
  };
  const attrMap = (attrStr) => {
    const out = {};
    const re = /([A-Za-z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(attrStr || "")) !== null) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
    return out;
  };
  const haversineKm = (lat1, lon1, lat2, lon2) => {
    const R = 6371, toR = Math.PI / 180;
    const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };
  const stepEstSec = (dKm, dEleM) => {
    const horizH = dKm / 4.0;
    const vertH = dEleM >= 0 ? (dEleM / 300.0) : (Math.abs(dEleM) / 500.0);
    return (Math.max(horizH, vertH) + 0.5 * Math.min(horizH, vertH)) * 3600;
  };
  const fmtTz = (ms) => {
    if (!Number.isFinite(ms)) return "";
    const dt = new Date(ms);
    if (isNaN(dt.getTime())) return "";
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz || "Asia/Taipei",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false
      }).formatToParts(dt);
      const map = {};
      parts.forEach((p) => { map[p.type] = p.value; });
      const hr = map.hour === "24" ? "00" : map.hour;
      return `${map.year}-${map.month}-${map.day}T${hr}:${map.minute}`;
    } catch (e) {
      return dt.toISOString().slice(0, 16);
    }
  };
  const simplifyDP = (pts, maxPts) => {
    if (!pts || pts.length <= maxPts) return pts || [];
    const dp = (arr, eps) => {
      if (arr.length <= 2) return arr;
      const first = arr[0], last = arr[arr.length - 1];
      let maxD = -1, idx = 0;
      const dx = last[1] - first[1], dy = last[0] - first[0];
      const len2 = dx * dx + dy * dy;
      for (let i = 1; i < arr.length - 1; i++) {
        const px = arr[i][1] - first[1], py = arr[i][0] - first[0];
        const d = len2 === 0 ? Math.hypot(px, py) : Math.abs(px * dy - py * dx) / Math.sqrt(len2);
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > eps) {
        return dp(arr.slice(0, idx + 1), eps).slice(0, -1).concat(dp(arr.slice(idx), eps));
      }
      return [first, last];
    };
    let tol = 0.00008;
    let out = dp(pts, tol);
    while (out.length > maxPts && tol < 0.05) { tol *= 1.6; out = dp(pts, tol); }
    if (out.length > maxPts) {
      const step = (out.length - 1) / (maxPts - 1);
      const sampled = [];
      for (let k = 0; k < maxPts - 1; k++) sampled.push(out[Math.round(k * step)]);
      sampled.push(out[out.length - 1]);
      out = sampled;
    }
    return out;
  };

  const metaBlock = (/<metadata(?:\s[^>]*)?>([\s\S]*?)<\/metadata>/i.exec(xmlText) || [])[1] || "";
  const trkBlock = (/<trk(?:\s[^>]*)?>([\s\S]*?)<\/trk>/i.exec(xmlText) || [])[1] || "";
  const rteBlock = (/<rte(?:\s[^>]*)?>([\s\S]*?)<\/rte>/i.exec(xmlText) || [])[1] || "";
  const trackName = tagText(trkBlock, "name") || tagText(rteBlock, "name") || tagText(metaBlock, "name") || String(fileName || "").replace(/\.gpx$/i, "") || "Hiking Trail";

  const parsePoints = (block, tag) => {
    const out = [];
    const re = new RegExp(`<${tag}\\s+([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${tag}>)`, "gi");
    let m;
    while ((m = re.exec(block)) !== null) {
      const a = attrMap(m[1]);
      const lat = parseFloat(a.lat), lon = parseFloat(a.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const body = m[2] || "";
      const eleStr = tagText(body, "ele");
      const ele = eleStr !== "" && Number.isFinite(parseFloat(eleStr)) ? parseFloat(eleStr) : null;
      const tStr = tagText(body, "time");
      const tMs = tStr ? Date.parse(tStr) : NaN;
      out.push({ lat, lon, ele, tMs: Number.isFinite(tMs) ? tMs : null });
    }
    return out;
  };

  const rawSegments = [];
  const segRe = /<trkseg(?:\s[^>]*)?>([\s\S]*?)<\/trkseg>/gi;
  let sm;
  while ((sm = segRe.exec(xmlText)) !== null) {
    const pts = parsePoints(sm[1], "trkpt");
    if (pts.length) rawSegments.push(pts);
  }
  if (!rawSegments.length) {
    const rteRe = /<rte(?:\s[^>]*)?>([\s\S]*?)<\/rte>/gi;
    let rm;
    while ((rm = rteRe.exec(xmlText)) !== null) {
      const pts = parsePoints(rm[1], "rtept");
      if (pts.length) rawSegments.push(pts);
    }
  }
  if (!rawSegments.length) throw new Error("No track or route points found in GPX");

  const flatPts = [];
  let totalDistKm = 0, gainM = 0, lossM = 0;
  let minEle = Infinity, maxEle = -Infinity, startEle = null, endEle = null;
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  let firstMs = null, lastMs = null, movingSec = 0, restSec = 0, estSec = 0;

  for (const seg of rawSegments) {
    let refEle = null, prev = null;
    for (const pt of seg) {
      if (pt.lat < minLat) minLat = pt.lat;
      if (pt.lat > maxLat) maxLat = pt.lat;
      if (pt.lon < minLon) minLon = pt.lon;
      if (pt.lon > maxLon) maxLon = pt.lon;
      if (pt.ele !== null) {
        if (pt.ele < minEle) minEle = pt.ele;
        if (pt.ele > maxEle) maxEle = pt.ele;
        if (startEle === null) startEle = pt.ele;
        endEle = pt.ele;
        if (refEle === null) refEle = pt.ele;
      }
      if (pt.tMs !== null) {
        if (firstMs === null) firstMs = pt.tMs;
        lastMs = pt.tMs;
      }
      if (prev) {
        const ds = haversineKm(prev.lat, prev.lon, pt.lat, pt.lon);
        if (ds < 50) {
          totalDistKm += ds;
          const dEle = (pt.ele !== null && prev.ele !== null) ? (pt.ele - prev.ele) : 0;
          estSec += stepEstSec(ds, dEle);
          if (pt.tMs !== null && prev.tMs !== null && pt.tMs >= prev.tMs) {
            const dtSec = (pt.tMs - prev.tMs) / 1000;
            if (dtSec > 0) {
              const speedKmh = ds / (dtSec / 3600);
              if (dtSec > 1800) {
                if (speedKmh >= 0.4 && ds >= 0.1) movingSec += dtSec;
                else restSec += dtSec;
              } else {
                if (speedKmh >= 0.5 || ds >= 0.008) movingSec += dtSec;
                else restSec += dtSec;
              }
            }
          }
        }
      }
      if (pt.ele !== null && refEle !== null) {
        const diff = pt.ele - refEle;
        if (diff >= 3.0) { gainM += diff; refEle = pt.ele; }
        else if (diff <= -3.0) { lossM += Math.abs(diff); refEle = pt.ele; }
      }
      const tOff = (firstMs !== null && pt.tMs !== null) ? Math.max(0, Math.round((pt.tMs - firstMs) / 1000)) : null;
      const row = {
        lat: Math.round(pt.lat * 100000) / 100000,
        lon: Math.round(pt.lon * 100000) / 100000,
        ele: pt.ele !== null ? Math.round(pt.ele * 10) / 10 : null,
        distKm: Math.round(totalDistKm * 1000) / 1000,
        gainM: Math.round(gainM),
        lossM: Math.round(lossM),
        tOff,
        estSec: Math.round(estSec)
      };
      pt._cum = row;
      flatPts.push(row);
      prev = pt;
    }
  }

  const hasTimestamps = firstMs !== null && lastMs !== null && lastMs > firstMs;
  const totalSec = hasTimestamps ? Math.round((lastMs - firstMs) / 1000) : 0;
  if (hasTimestamps && movingSec === 0 && totalSec > 0) movingSec = totalSec;

  const firstP = flatPts[0], lastP = flatPts[flatPts.length - 1];
  const endGapKm = haversineKm(firstP.lat, firstP.lon, lastP.lat, lastP.lon);
  const routeType = (endGapKm < 0.35 && totalDistKm > 1.0) ? "loop" : "point_to_point";

  let snappedWpts = [];
  const wptRe = /<wpt\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/wpt>)/gi;
  let wm;
  let wi = 0;
  while ((wm = wptRe.exec(xmlText)) !== null) {
    wi++;
    const a = attrMap(wm[1]);
    const wlat = parseFloat(a.lat), wlon = parseFloat(a.lon);
    if (!Number.isFinite(wlat) || !Number.isFinite(wlon)) continue;
    const body = wm[2] || "";
    const wname = tagText(body, "name") || tagText(body, "desc") || ("WPT " + wi);
    const weleStr = tagText(body, "ele");
    const wele = weleStr !== "" && Number.isFinite(parseFloat(weleStr)) ? parseFloat(weleStr) : null;
    let bestIdx = 0, bestDist = Infinity;
    for (let fi = 0; fi < flatPts.length; fi++) {
      const dKm = haversineKm(wlat, wlon, flatPts[fi].lat, flatPts[fi].lon);
      if (dKm < bestDist) { bestDist = dKm; bestIdx = fi; }
    }
    if (bestDist <= 2.5) {
      const fp = flatPts[bestIdx];
      snappedWpts.push({
        idx: bestIdx,
        name: wname.slice(0, 80),
        lat: Math.round(wlat * 100000) / 100000,
        lon: Math.round(wlon * 100000) / 100000,
        ele: wele !== null ? Math.round(wele) : (fp.ele !== null ? Math.round(fp.ele) : null),
        distKm: Math.round(fp.distKm * 100) / 100,
        gainM: fp.gainM,
        lossM: fp.lossM,
        cumSec: fp.tOff,
        estCumSec: fp.estSec
      });
    }
  }
  snappedWpts.sort((a, b) => a.idx - b.idx);

  if (snappedWpts.length < 2 && flatPts.length >= 2) {
    const autoList = [{
      idx: 0, name: "Start / Trailhead", lat: firstP.lat, lon: firstP.lon,
      ele: firstP.ele !== null ? Math.round(firstP.ele) : null,
      distKm: 0, gainM: 0, lossM: 0, cumSec: firstP.tOff, estCumSec: 0, auto: true
    }];
    let peakIdx = -1, peakVal = -Infinity;
    for (let pi = 0; pi < flatPts.length; pi++) {
      if (flatPts[pi].ele !== null && flatPts[pi].ele > peakVal) { peakVal = flatPts[pi].ele; peakIdx = pi; }
    }
    const splitStep = totalDistKm <= 6 ? 1 : (totalDistKm <= 15 ? 2 : 5);
    let nextMark = splitStep;
    for (let si = 1; si < flatPts.length - 1; si++) {
      const pt2 = flatPts[si];
      if (peakIdx === si && si > flatPts.length * 0.08 && si < flatPts.length * 0.92) {
        autoList.push({
          idx: si, name: `High Point (${Math.round(peakVal)}m)`,
          lat: pt2.lat, lon: pt2.lon, ele: Math.round(peakVal),
          distKm: Math.round(pt2.distKm * 100) / 100, gainM: pt2.gainM, lossM: pt2.lossM,
          cumSec: pt2.tOff, estCumSec: pt2.estSec, auto: true
        });
      } else if (pt2.distKm >= nextMark && (totalDistKm - pt2.distKm) >= splitStep * 0.4) {
        autoList.push({
          idx: si, name: `${Math.round(nextMark * 10) / 10} km`,
          lat: pt2.lat, lon: pt2.lon, ele: pt2.ele !== null ? Math.round(pt2.ele) : null,
          distKm: Math.round(pt2.distKm * 100) / 100, gainM: pt2.gainM, lossM: pt2.lossM,
          cumSec: pt2.tOff, estCumSec: pt2.estSec, auto: true
        });
        nextMark += splitStep;
      }
    }
    autoList.push({
      idx: flatPts.length - 1, name: "Finish", lat: lastP.lat, lon: lastP.lon,
      ele: lastP.ele !== null ? Math.round(lastP.ele) : null,
      distKm: Math.round(lastP.distKm * 100) / 100, gainM: lastP.gainM, lossM: lastP.lossM,
      cumSec: lastP.tOff, estCumSec: lastP.estSec, auto: true
    });
    snappedWpts.forEach((uw) => autoList.push(uw));
    autoList.sort((a, b) => a.idx - b.idx);
    snappedWpts = autoList;
  }

  const totalRawCount = rawSegments.reduce((acc, s) => acc + s.length, 0);
  const simplifiedTracks = rawSegments.map((seg) => {
    const quota = Math.max(8, Math.round((seg.length / Math.max(1, totalRawCount)) * 240));
    const rawArr = seg.map((p) => [p._cum.lat, p._cum.lon, p._cum.ele, p._cum.distKm, p._cum.tOff]);
    return simplifyDP(rawArr, quota);
  }).filter((a) => a.length > 0);

  const recStart = hasTimestamps ? fmtTz(firstMs) : "";
  const recEnd = hasTimestamps ? fmtTz(lastMs) : "";

  return sanitizeGpxPayload({
    fileName: String(fileName || "").slice(0, 120),
    trackName: trackName.slice(0, 120),
    routeType,
    hasTimestamps,
    distanceKm: Math.round(totalDistKm * 100) / 100,
    gainM: Math.round(gainM),
    lossM: Math.round(lossM),
    minEleM: Number.isFinite(minEle) ? Math.round(minEle) : null,
    maxEleM: Number.isFinite(maxEle) ? Math.round(maxEle) : null,
    startEleM: startEle !== null ? Math.round(startEle) : null,
    endEleM: endEle !== null ? Math.round(endEle) : null,
    recordedStart: recStart,
    recordedEnd: recEnd,
    totalSec,
    movingSec: Math.round(movingSec),
    restSec: Math.round(restSec),
    estSec: Math.round(estSec),
    paceFactor: 1,
    plannedStartTime: recStart ? recStart.slice(11, 16) : "06:00",
    bounds: {
      minLat: Math.round(minLat * 100000) / 100000,
      maxLat: Math.round(maxLat * 100000) / 100000,
      minLon: Math.round(minLon * 100000) / 100000,
      maxLon: Math.round(maxLon * 100000) / 100000
    },
    tracks: simplifiedTracks,
    wpts: snappedWpts.slice(0, 60).map((w) => {
      const o = { name: w.name, lat: w.lat, lon: w.lon, ele: w.ele, distKm: w.distKm, gainM: w.gainM, lossM: w.lossM, cumSec: w.cumSec, estCumSec: w.estCumSec };
      if (w.auto) o.auto = true;
      return o;
    })
  });
}

async function extractDocxText(u8) {
  try {
    // Scan ZIP local file headers or central directory for word/document.xml
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = 0;
    const dec = new TextDecoder();
    while (pos + 30 <= u8.length) {
      if (dv.getUint32(pos, true) !== 0x04034b50) break;
      const compMethod = dv.getUint16(pos + 8, true);
      const compSize = dv.getUint32(pos + 18, true);
      const fnLen = dv.getUint16(pos + 26, true);
      const exLen = dv.getUint16(pos + 28, true);
      const fn = dec.decode(u8.subarray(pos + 30, pos + 30 + fnLen));
      const dataStart = pos + 30 + fnLen + exLen;
      const dataEnd = compSize > 0 ? (dataStart + compSize) : u8.length;
      if (fn === "word/document.xml" && dataEnd <= u8.length && typeof DecompressionStream !== "undefined") {
        const slice = u8.subarray(dataStart, dataEnd);
        let xmlStr = "";
        if (compMethod === 0) {
          xmlStr = dec.decode(slice);
        } else if (compMethod === 8) {
          const ds = new DecompressionStream("deflate-raw");
          const w = ds.writable.getWriter();
          w.write(slice);
          w.close();
          const buf = await new Response(ds.readable).arrayBuffer();
          xmlStr = dec.decode(buf);
        }
        if (xmlStr) {
          return xmlStr
            .replace(/<w:p[^>]*>/g, "\n")
            .replace(/<w:tab\/>/g, "\t")
            .replace(/<[^>]+>/g, "")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
            .slice(0, 15000);
        }
      }
      if (compSize === 0) break;
      pos = dataEnd;
    }
  } catch (e) {}
  return "";
}

async function extractPdfTextFallback(u8) {
  try {
    const latin = new TextDecoder("latin1").decode(u8);
    const chunks = [];
    // Attempt FlateDecode streams if small PDF
    const streamRe = /<<[\s\S]{0,400}?\/FlateDecode[\s\S]{0,400}?>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let sm;
    let decodedCount = 0;
    if (typeof DecompressionStream !== "undefined") {
      while ((sm = streamRe.exec(latin)) !== null && decodedCount < 16) {
        decodedCount++;
        const rawStr = sm[1];
        const rawBytes = new Uint8Array(rawStr.length);
        for (let i = 0; i < rawStr.length; i++) rawBytes[i] = rawStr.charCodeAt(i) & 0xff;
        try {
          const ds = new DecompressionStream("deflate");
          const w = ds.writable.getWriter();
          w.write(rawBytes);
          w.close();
          const outBuf = await new Response(ds.readable).arrayBuffer();
          const s = new TextDecoder("latin1").decode(outBuf);
          const litRe = /\(([^()\\]{2,200})\)\s*Tj/g;
          let lm;
          while ((lm = litRe.exec(s)) !== null) chunks.push(lm[1]);
        } catch (e) {}
      }
    }
    const rawLitRe = /\(([^()\\]{3,200})\)\s*Tj/g;
    let rm;
    while ((rm = rawLitRe.exec(latin)) !== null && chunks.length < 400) chunks.push(rm[1]);
    return chunks.join(" ").replace(/\s+/g, " ").trim().slice(0, 12000);
  } catch (e) {
    return "";
  }
}

async function fetchLinkContext(urlStr) {
  if (!isPublicHttpUrl(urlStr)) {
    throw new Error("僅支援公開的 http:// 或 https:// 網址 / Only public http(s) URLs are allowed");
  }
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 8500) : null;
  let res;
  try {
    res = await fetch(urlStr, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; 888travelBot/2.12; +https://travel.david888.com)",
        "Accept": "text/html,application/xhtml+xml,application/gpx+xml,text/plain,text/markdown;q=0.9,*/*;q=0.8"
      },
      ...(ctrl ? { signal: ctrl.signal } : {})
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`無法讀取連結 (HTTP ${res.status})`);
  if (!isPublicHttpUrl(res.url || urlStr)) throw new Error("Redirected to disallowed URL");
  const ctype = (res.headers.get("content-type") || "").toLowerCase();
  const text = (await res.text()).slice(0, 260000);
  if (ctype.includes("gpx") || (/<gpx[\s>]/i.test(text) && (/<trkpt[\s>]/i.test(text) || /<rtept[\s>]/i.test(text)))) {
    return { kind: "gpx", url: res.url || urlStr, title: urlStr.split("/").pop() || "route.gpx", text };
  }
  const getMeta = (pat) => {
    const m = pat.exec(text);
    return m ? decodeHtmlEntities(m[1]).trim() : "";
  };
  const title = getMeta(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
    || getMeta(/<title[^>]*>([\s\S]*?)<\/title>/i)
    || res.url || urlStr;
  const description = getMeta(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
    || getMeta(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
  const ldJsonBlocks = [];
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let lm;
  while ((lm = ldRe.exec(text)) !== null && ldJsonBlocks.length < 3) {
    ldJsonBlocks.push(lm[1].trim().slice(0, 2500));
  }
  const plainText = decodeHtmlEntities(
    text
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
      .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
  ).trim().slice(0, 12000);

  return {
    kind: "webpage",
    url: res.url || urlStr,
    title: title.slice(0, 180),
    description: description.slice(0, 500),
    ldJson: ldJsonBlocks.join("\n"),
    text: plainText
  };
}

async function saveVaultFile(env, uid, { name, mime, bytes, kind = "other", note = "", extractedText = "", tripId = "", sid = "", shareable = undefined }) {
  const targetUid = uid || "usr_admin";
  if (!bytes || bytes.byteLength === 0) throw new Error("Empty file");
  if (bytes.byteLength > 10 * 1024 * 1024) throw new Error("檔案大小不可超過 10 MB / File exceeds 10 MB limit");
  const fid = "f_" + randHex(8);
  const cleanName = String(name || "file").replace(/[\\/\r\n<>:"|?*]+/g, "_").trim().slice(0, 160) || "file";
  let cleanMime = String(mime || "application/octet-stream").trim().slice(0, 120);
  if (cleanMime === "application/octet-stream") {
    const extM = cleanName.toLowerCase().match(/\.(mp4|mov|webm|m4a|mp3|wav|ogg|aac)$/);
    const extMap = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", aac: "audio/aac" };
    if (extM && extMap[extM[1]]) cleanMime = extMap[extM[1]];
  }
  const meta = {
    id: fid,
    uid: targetUid,
    name: cleanName,
    mime: cleanMime,
    size: bytes.byteLength,
    kind: ["ticket", "pass", "gpx", "menu", "doc", "screenshot", "video", "audio", "other"].includes(kind) ? kind : "other",
    ...(shareable !== undefined ? { shareable: Boolean(shareable) } : {}),
    note: String(note || "").trim().slice(0, 300),
    extractedText: String(extractedText || "").trim().slice(0, 2000),
    tripId: tripId ? String(tripId).trim() : "",
    sid: sid ? String(sid).trim() : "",
    createdAt: Date.now()
  };

  await env.TRIPS.put(`file:${targetUid}:${fid}`, bytes);
  await env.TRIPS.put(`filemeta:${targetUid}:${fid}`, JSON.stringify(meta));

  // Maintain user file index
  let idx = [];
  try {
    const rawIdx = await env.TRIPS.get(`fileidx:${targetUid}`);
    if (rawIdx) idx = JSON.parse(rawIdx);
  } catch (e) {}
  if (!Array.isArray(idx)) idx = [];
  idx = [meta, ...idx.filter((x) => x && x.id !== fid)].slice(0, 250);
  await env.TRIPS.put(`fileidx:${targetUid}`, JSON.stringify(idx));

  const ref = sanitizeAttachmentRef(meta);
  if (tripId && ref) {
    const store = await loadStore(env, targetUid);
    const t = store.trips[tripId];
    if (t) {
      if (sid) {
        const s = (t.segments || []).find((x) => x.sid === sid);
        if (s) {
          s.attachments = sanitizeAttachmentsList([...(s.attachments || []), ref]);
          s.source = "manual";
        }
      } else {
        t.attachments = sanitizeAttachmentsList([...(t.attachments || []), ref]);
      }
      t.updatedAt = Date.now();
      await saveStore(env, store, targetUid);
    }
  }
  return { meta, ref };
}

async function readVaultFile(env, uid, fid) {
  const targetUid = uid || "usr_admin";
  const cleanId = String(fid || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanId) return null;
  const [metaRaw, bytes] = await Promise.all([
    env.TRIPS.get(`filemeta:${targetUid}:${cleanId}`),
    env.TRIPS.get(`file:${targetUid}:${cleanId}`, "arrayBuffer")
  ]);
  if (!metaRaw || !bytes) return null;
  try {
    return { meta: JSON.parse(metaRaw), bytes };
  } catch (e) {
    return null;
  }
}

async function listVaultFiles(env, uid, tripId = "") {
  const targetUid = uid || "usr_admin";
  let idx = [];
  try {
    const raw = await env.TRIPS.get(`fileidx:${targetUid}`);
    if (raw) idx = JSON.parse(raw);
  } catch (e) {}
  if (!Array.isArray(idx)) idx = [];
  if (tripId) return idx.filter((f) => f && f.tripId === tripId);
  return idx;
}

async function deleteVaultFile(env, uid, fid) {
  const targetUid = uid || "usr_admin";
  const cleanId = String(fid || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanId) return false;
  await Promise.all([
    env.TRIPS.delete(`file:${targetUid}:${cleanId}`),
    env.TRIPS.delete(`filemeta:${targetUid}:${cleanId}`)
  ]);
  try {
    const rawIdx = await env.TRIPS.get(`fileidx:${targetUid}`);
    if (rawIdx) {
      const idx = JSON.parse(rawIdx).filter((x) => x && x.id !== cleanId);
      await env.TRIPS.put(`fileidx:${targetUid}`, JSON.stringify(idx));
    }
  } catch (e) {}
  const store = await loadStore(env, targetUid);
  let changed = false;
  for (const t of Object.values(store.trips || {})) {
    if (Array.isArray(t.attachments) && t.attachments.some((a) => a.id === cleanId)) {
      t.attachments = t.attachments.filter((a) => a.id !== cleanId);
      t.updatedAt = Date.now();
      changed = true;
    }
    for (const s of (t.segments || [])) {
      if (Array.isArray(s.attachments) && s.attachments.some((a) => a.id === cleanId)) {
        s.attachments = s.attachments.filter((a) => a.id !== cleanId);
        t.updatedAt = Date.now();
        changed = true;
      }
    }
  }
  if (changed) await saveStore(env, store, targetUid);
  return true;
}

function serveVaultFileResponse(meta, bytes, forceDownload = false) {
  const mime = (meta.mime || "application/octet-stream").toLowerCase();
  const safeInline = /^(image\/(png|jpeg|jpg|webp|gif|avif)|application\/pdf|text\/(plain|markdown|csv)|application\/json|video\/(mp4|webm|quicktime|ogg)|audio\/(mpeg|mp4|webm|ogg|wav|aac|x-m4a))/.test(mime);
  const disp = (forceDownload || !safeInline) ? "attachment" : "inline";
  const safeFn = encodeURIComponent(meta.name || "file");
  const outMime = (!safeInline && (mime.includes("html") || mime.includes("svg"))) ? "text/plain; charset=utf-8" : (meta.mime || "application/octet-stream");
  return new Response(bytes, {
    headers: {
      "Content-Type": outMime,
      "Content-Disposition": `${disp}; filename*=UTF-8''${safeFn}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=3600"
    }
  });
}

function tripToMarkdown(t) {
  const undecided = isUndecidedTrip(t);
  const days = tripDayCount(t);
  const lines = [];
  lines.push(`# ${t.label || t.to || "Trip"}`);
  lines.push("");
  lines.push(`- **Route**: ${t.from || "?"} → ${t.to || "?"}`);
  lines.push(`- **Dates**: ${undecided ? `Undecided (${days} days${t.versionTag ? ` · ${t.versionTag}` : ""})` : `${t.start} ~ ${t.end} (${days} days)`}`);
  if (t.activeRoute) lines.push(`- **Active Route**: ${shareRouteLabel(t.activeRoute) || t.activeRoute}`);
  const drMap = sanitizeDayRoutes(t.dayRoutes, t);
  const drKeys = Object.keys(drMap).sort();
  if (drKeys.length) {
    lines.push(`- **Day Route Overrides**: ${drKeys.map((k) => `${k} → ${shareRouteLabel(drMap[k]) || drMap[k]}`).join(", ")}`);
  }
  if (t.timezone) lines.push(`- **Timezone**: \`${t.timezone}\`${t.homeTimezone && t.homeTimezone !== t.timezone ? ` (Home: \`${t.homeTimezone}\`)` : ""}`);
  if (t.currency) lines.push(`- **Currency**: \`${t.currency}\``);
  if (t.travelers > 0) lines.push(`- **Travelers**: ${t.travelers} 人`);
  const costSum = computeTripCostSummary(t);
  if (costSum.hasCosts) {
    const cStr = Object.values(costSum.byCurrency).map((c) => {
      let cs = `${c.currency} ${c.total}`;
      if (c.perPersonTotal != null) cs += ` (~${c.currency} ${c.perPersonTotal}/person)`;
      return cs;
    }).join(" · ");
    lines.push(`- **Estimated Cost**: ${cStr}`);
  }
  if (costSum.cashOnlyCount > 0) {
    const cashC = Object.entries(costSum.cashOnlyByCurrency || {}).map(([cur, amt]) => `${cur} ${amt}`).join(" · ");
    const cashNames = (costSum.cashOnlySegments || []).map((x) => x.name).filter(Boolean).join(", ");
    lines.push(`- **Cash Only Reminder (💵 僅收現金)**: ${costSum.cashOnlyCount} stops${cashC ? ` · Cash ${cashC}` : ""}${cashNames ? ` (${cashNames})` : ""}`);
  }
  const dayCostKeys = Object.keys(costSum.days || {}).sort();
  if (dayCostKeys.length) {
    const dStr = dayCostKeys.map((dk) => {
      const dc = costSum.days[dk];
      const hasCashAmt = Object.values(dc.byCurrency || {}).some((c) => (c.cashOnlyTotal || 0) > 0);
      const parts = Object.values(dc.byCurrency || {}).map((c) => `${c.currency} ${c.total}${c.cashOnlyTotal > 0 ? ` (Cash ${c.cashOnlyTotal})` : ""}`);
      if (!parts.length && dc.cashOnlyCount > 0) parts.push(`💵 ${dc.cashOnlyCount} cash-only`);
      else if (parts.length && !hasCashAmt && dc.cashOnlyCount > 0) parts.push(`💵 ${dc.cashOnlyCount} cash-only`);
      return `${dk}: ${parts.join(" + ")}`;
    }).join(" | ");
    lines.push(`- **Daily Subtotals**: ${dStr}`);
  }
  lines.push("");
  if (Array.isArray(t.deadlines) && t.deadlines.length) {
    lines.push("## Deadlines");
    lines.push("");
    for (const dl of sanitizeDeadlinesList(t.deadlines)) {
      lines.push(`- [${dl.done ? "x" : " "}] **${dl.at}** [${dl.type}] ${dl.note || ""}`);
    }
    lines.push("");
  }
  if (t.notes) {
    lines.push("## Notes & Overview");
    lines.push("");
    lines.push(t.notes.trim());
    lines.push("");
  }
  const segs = (t.segments || []).slice().sort(segCmp);
  if (segs.length) {
    lines.push("## Itinerary");
    lines.push("");
    for (const s of segs) {
      const when = s.unscheduled
        ? "Unscheduled"
        : (s.start
            ? `${s.start}${s.end && s.end !== s.start ? ` – ${s.end}` : ""}`
            : (s.day ? `Day ${s.day}${s.endDay && s.endDay > s.day ? `–${s.endDay}` : ""}${s.startTime ? ` ${s.startTime}${s.endTime ? `–${s.endTime}` : ""}` : ""}` : "TBD"));
      const rLbl = s.route ? ` [${shareRouteLabel(s.route) || s.route}]` : "";
      const stLbl = s.liveStatus === "done" ? " ✅" : (s.liveStatus === "skipped" ? " ⏭️" : "");
      lines.push(`### [${s.type || "other"}]${rLbl} ${s.name || "Plan"} (${when})${stLbl}`);
      if (s.address) lines.push(`- **Address**: ${s.address}`);
      if (Array.isArray(s.spots) && s.spots.length) {
        lines.push("- **Navigation Pins**:");
        for (const sp of s.spots) {
          const su = spotMapsUrl(sp);
          const lbl = sp.name || sp.address || "Pin";
          lines.push(`  - ${su ? `[${lbl}](${su})` : lbl}${sp.address && sp.name ? ` — ${sp.address}` : ""}${sp.note ? ` (${sp.note})` : ""}`);
        }
      }
      if (s.conf && !/^(man:|seed|gcal:)/.test(s.conf)) lines.push(`- **Confirmation**: \`${s.conf}\``);
      if (s.cost) {
        const sc = sanitizeCostPayload(s.cost);
        if (sc) {
          const dispPaid = sc.status === "paid" ? Math.max(sc.amount, sc.paidAmount) : sc.paidAmount;
          const pmTag = sc.paymentMethod === "cash_only" ? " [💵 Cash Only / 僅收現金]" : (sc.paymentMethod ? ` [${sc.paymentMethod}]` : "");
          const ppTag = (sc.perPerson != null && sc.pax > 1) ? ` (${sc.perPerson} × ${sc.pax}人)` : "";
          lines.push(`- **Cost**: ${sc.currency} ${sc.amount}${ppTag} (Paid ${dispPaid}, Status: ${sc.status}${sc.dueDate ? `, Due ${sc.dueDate}` : ""})${pmTag}`);
        }
      }
      if (Array.isArray(s.deadlines) && s.deadlines.length) {
        for (const dl of sanitizeDeadlinesList(s.deadlines)) {
          lines.push(`- **Deadline**: [${dl.done ? "x" : " "}] ${dl.at} [${dl.type}] ${dl.note || ""}`);
        }
      }
      if (s.note) lines.push(`- **Notes**: ${s.note}`);
      if (s.videoUrl) lines.push(`- **Video**: ${s.videoUrl}`);
      if (s.gpx && s.gpx.distanceKm) {
        const g = s.gpx;
        const durSec = g.movingSec || g.totalSec || Math.round((g.estSec || 0) * (g.paceFactor || 1));
        const durM = Math.round(durSec / 60);
        const durStr = durM >= 60 ? `${Math.floor(durM / 60)}h ${String(durM % 60).padStart(2, "0")}m` : `${durM}m`;
        const ef = calcGpxEffort(g);
        const epStr = ef.ep ? ` · EP ${ef.ep.toFixed(1)}${ef.epPerHour !== null ? ` (${ef.epPerHour.toFixed(1)} EP/h)` : ""}` : "";
        lines.push(`- **GPX Trail**: ${Number(g.distanceKm).toFixed(2)} km · +${Math.round(g.gainM || 0)}m / -${Math.round(g.lossM || 0)}m${g.maxEleM != null ? ` · Max ${Math.round(g.maxEleM)}m` : ""}${durStr ? ` · ${g.hasTimestamps ? "" : "~"}${durStr}` : ""}${epStr}`);
      }
      if (s.menu && Array.isArray(s.menu.items) && s.menu.items.length) {
        const cur = s.menu.currency || "";
        const pre = s.menu.items.filter((it) => (it.qty || 0) > 0);
        const estSum = pre.reduce((acc, it) => acc + (Number(it.price) || 0) * (it.qty || 0), 0);
        lines.push(`- **Menu & Pre-order** (${s.menu.items.length} items${pre.length ? `, ${pre.length} pre-selected` : ""}${estSum > 0 ? `, est. ${cur} ${estSum}` : ""}):`);
        for (const it of (pre.length ? pre : s.menu.items.slice(0, 12))) {
          const pStr = it.price != null ? `${cur} ${it.price}` : (it.priceText || "");
          const qStr = (it.qty || 0) > 0 ? ` **x${it.qty}**${it.forWhom ? ` (${it.forWhom})` : ""}` : "";
          lines.push(`  - ${it.recommended ? "⭐ " : ""}${it.name}${it.originalName ? ` / ${it.originalName}` : ""}${pStr ? ` — ${pStr}` : ""}${qStr}`);
        }
      }
      if (s.fallback && s.fallback.name) {
        lines.push(`- **Fallback**: ${s.fallback.name}${s.fallback.address ? ` (${s.fallback.address})` : ""}${s.fallback.note ? ` — ${s.fallback.note}` : ""}`);
      }
      if (Array.isArray(s.attachments) && s.attachments.length) {
        lines.push(`- **Attachments**: ${s.attachments.map((a) => `${a.name} (${a.kind})`).join(", ")}`);
      }
      lines.push("");
    }
  }
  if (Array.isArray(t.logs) && t.logs.length) {
    lines.push("## Field Logs & Reflections");
    lines.push("");
    const tagLbl = { avoid: "⚠️ Avoid / Lesson", tip: "💡 Tip", highlight: "⭐ Highlight" };
    for (const lg of t.logs) {
      const mStr = (lg.media && lg.media.length) ? ` [${lg.media.map((m) => m.name).join(", ")}]` : "";
      lines.push(`- **${tagLbl[lg.tag] || "💡 Note"}**: ${lg.text || ""}${mStr}`);
    }
    lines.push("");
  }
  if (Array.isArray(t.links) && t.links.length) {
    lines.push("## Reference Links & Guides");
    lines.push("");
    for (const l of t.links) {
      lines.push(`- [${l.title || l.url}](${l.url})${l.recommendedBy ? ` — *by ${l.recommendedBy}*` : ""}${l.summary ? `: ${l.summary}` : ""}`);
    }
    lines.push("");
  }
  if (Array.isArray(t.attachments) && t.attachments.length) {
    lines.push("## Attached Files");
    lines.push("");
    for (const a of t.attachments) {
      lines.push(`- \`${a.name}\` (${a.kind}, ${Math.max(1, Math.round((a.size || 0) / 1024))} KB)${a.note ? ` — ${a.note}` : ""}`);
    }
    lines.push("");
  }
  if (Array.isArray(t.packing) && t.packing.length) {
    lines.push("## Packing Checklist");
    lines.push("");
    for (const p of sanitizePackingList(t.packing)) {
      lines.push(`- [${p.checked ? "x" : " "}] ${p.name}${p.category ? ` *(${p.category})*` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function dispatchSmartIngest(env, uid, params) {
  const {
    mode = "auto",
    tripId = "",
    sid = "",
    text = "",
    url = "",
    fileName = "",
    mime = "",
    bytes = null,
    saveFile = true,
    apply = false,
    recommendedBy = ""
  } = params || {};

  const store = await loadStore(env, uid);
  const activeTrip = tripId && store.trips[tripId] ? store.trips[tripId] : null;
  const tz = (activeTrip && activeTrip.timezone) || "Asia/Taipei";
  const cleanMime = String(mime || "").toLowerCase();
  const lowerName = String(fileName || "").toLowerCase();

  // 1. Direct GPX XML fast-path (file or text or .gpx URL)
  const isGpxFile = lowerName.endsWith(".gpx") || cleanMime.includes("gpx");
  if (isGpxFile && bytes) {
    const xmlText = new TextDecoder().decode(bytes);
    const parsedGpx = parseGpxXmlServer(xmlText, fileName, tz);
    let savedVault = null;
    if (saveFile) {
      savedVault = await saveVaultFile(env, uid, {
        name: fileName || "route.gpx",
        mime: "application/gpx+xml",
        bytes,
        kind: "gpx",
        note: `${parsedGpx.distanceKm} km · +${parsedGpx.gainM}m`,
        tripId,
        sid
      });
    }
    const segProposal = {
      type: "hike",
      name: parsedGpx.trackName || fileName.replace(/\.gpx$/i, ""),
      start: parsedGpx.recordedStart || (activeTrip && !isUndecidedTrip(activeTrip) ? `${activeTrip.start}T${parsedGpx.plannedStartTime || "06:00"}` : ""),
      end: parsedGpx.recordedEnd || "",
      day: (activeTrip && isUndecidedTrip(activeTrip)) ? 1 : undefined,
      startTime: parsedGpx.plannedStartTime || "06:00",
      note: `${parsedGpx.distanceKm} km · +${parsedGpx.gainM}m / -${parsedGpx.lossM}m`,
      gpx: parsedGpx,
      attachments: savedVault && savedVault.ref ? [savedVault.ref] : []
    };
    if (apply && activeTrip) {
      const segObj = buildManualSegment(segProposal);
      activeTrip.segments = activeTrip.segments || [];
      activeTrip.segments.push(segObj);
      activeTrip.segments.sort(segCmp);
      activeTrip.updatedAt = Date.now();
      await saveStore(env, store, uid);
    }
    return {
      ok: true,
      detectedKind: "gpx_trail",
      summary: `已解析 GPX 路線：${parsedGpx.trackName} (${parsedGpx.distanceKm} km, +${parsedGpx.gainM}m)`,
      gpx: parsedGpx,
      segments: [segProposal],
      menu: null,
      link: null,
      attachment: savedVault ? savedVault.ref : null
    };
  }

  // 2. Link URL Fetching (with SSRF protection)
  let fetchedLink = null;
  let extraText = String(text || "").trim();
  if (url) {
    fetchedLink = await fetchLinkContext(url);
    if (fetchedLink.kind === "gpx") {
      const gpxBytes = new TextEncoder().encode(fetchedLink.text);
      return await dispatchSmartIngest(env, uid, {
        ...params,
        url: "",
        fileName: fetchedLink.title || "linked-route.gpx",
        mime: "application/gpx+xml",
        bytes: gpxBytes
      });
    }
    extraText = `[網頁連結 URL]: ${fetchedLink.url}\n[網頁標題]: ${fetchedLink.title}\n[描述]: ${fetchedLink.description || ""}\n`
      + (fetchedLink.ldJson ? `[結構化資料 JSON-LD]:\n${fetchedLink.ldJson}\n` : "")
      + `[網頁內文擷取]:\n${fetchedLink.text}`
      + (extraText ? `\n\n[使用者補充說明]:\n${extraText}` : "");
  }

  // 3. Extract text or prepare binary content for PDF / Image / DOCX / Markdown
  const isImage = cleanMime.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(lowerName);
  const isPdf = cleanMime === "application/pdf" || lowerName.endsWith(".pdf");
  const isDocx = cleanMime.includes("wordprocessingml") || lowerName.endsWith(".docx");
  let docText = extraText;
  let binaryB64 = "";
  let binaryMime = cleanMime || "application/octet-stream";

  if (bytes) {
    if (isImage) {
      binaryB64 = uint8ToBase64(bytes);
      if (!binaryMime.startsWith("image/")) {
        binaryMime = lowerName.endsWith(".png") ? "image/png" : (lowerName.endsWith(".webp") ? "image/webp" : "image/jpeg");
      }
    } else if (isPdf) {
      binaryB64 = uint8ToBase64(bytes);
      binaryMime = "application/pdf";
      const pdfFallbackText = await extractPdfTextFallback(bytes);
      if (pdfFallbackText) docText = (docText ? docText + "\n\n" : "") + `[PDF 文字萃取]:\n${pdfFallbackText}`;
    } else if (isDocx) {
      const docxTxt = await extractDocxText(bytes);
      docText = (docText ? docText + "\n\n" : "") + (docxTxt || "(無法從 .docx 讀取文字，請改存為 PDF 或貼上文字)");
    } else {
      const txtDecoded = new TextDecoder().decode(bytes);
      docText = (docText ? docText + "\n\n" : "") + txtDecoded.slice(0, 18000);
    }
  }

  if (!docText && !binaryB64) {
    return { ok: false, status: 400, error: "INVALID_INPUT", message: "請提供檔案、截圖、連結或文字內容 / Provide file, image, URL, or text" };
  }

  // Detect default attachment kind
  let inferredKind = "other";
  if (mode === "menu") inferredKind = "menu";
  else if (isImage) inferredKind = mode === "booking" ? "ticket" : "screenshot";
  else if (isPdf || lowerName.endsWith(".md") || lowerName.endsWith(".txt") || isDocx) inferredKind = "doc";

  // Save uploaded file to KV vault first if requested
  let savedVault = null;
  if (bytes && saveFile) {
    savedVault = await saveVaultFile(env, uid, {
      name: fileName || (isImage ? "screenshot.png" : (isPdf ? "document.pdf" : "note.md")),
      mime: binaryMime,
      bytes,
      kind: inferredKind,
      note: url ? `Source: ${url}` : "",
      extractedText: docText ? docText.slice(0, 1000) : "",
      tripId,
      sid
    });
  }

  // Check LLM configuration
  const llm = await getLLMConfig(env, uid);
  const linkObjBase = fetchedLink ? sanitizeLinkRef({
    url: fetchedLink.url,
    title: fetchedLink.title,
    summary: fetchedLink.description || "",
    category: mode === "menu" ? "food" : "guide",
    recommendedBy
  }) : null;

  if (llm.byokRequired || !llm.apiKey) {
    // Graceful non-LLM fallback when saving links/markdown/files without LLM key
    if (apply && activeTrip && linkObjBase) {
      activeTrip.links = sanitizeLinksList([...(activeTrip.links || []), linkObjBase]);
      activeTrip.updatedAt = Date.now();
      await saveStore(env, store, uid);
    }
    return {
      ok: true,
      llmSkipped: true,
      detectedKind: fetchedLink ? "link_bookmark" : inferredKind,
      summary: fetchedLink
        ? `已擷取連結書籤「${fetchedLink.title}」（未設定 AI 模型金鑰，略過自動結構化提取）`
        : `檔案已儲存至雲端檔案庫（未設定 AI 模型金鑰，略過自動解析）`,
      segments: [],
      menu: null,
      link: linkObjBase,
      gpx: null,
      attachment: savedVault ? savedVault.ref : null
    };
  }

  const tripHint = activeTrip
    ? `Active Trip: ${activeTrip.label || activeTrip.to} (${activeTrip.from || "?"} -> ${activeTrip.to}), `
      + (isUndecidedTrip(activeTrip) ? `Undecided Draft ${tripDayCount(activeTrip)} days` : `${activeTrip.start} to ${activeTrip.end}`)
      + `, Timezone: ${activeTrip.timezone || "Asia/Taipei"}`
    : "No active trip selected.";

  const sysPrompt = `You are 888travel's multimodal travel document, ticket screenshot, link bookmark, and restaurant menu parser.
Analyze the user's input (${mode === "auto" ? "auto-detect type" : "focus mode: " + mode}) and return ONLY ONE valid JSON object (no markdown fences, no commentary) with this schema:
{
  "detectedKind": "flight_ticket|hotel_booking|rail_ticket|restaurant_menu|travel_guide|link_bookmark|other",
  "summary": "1-2 sentence Traditional Chinese summary of what was extracted",
  "segments": [
    {
      "type": "flight|hotel|restaurant|car|ride|rail|hike|other",
      "name": "Clean concise title (e.g. 'JX802 TPE ➔ NRT' or restaurant/spot name)",
      "address": "Airport/Terminal/Address if known",
      "start": "YYYY-MM-DDTHH:mm or YYYY-MM-DD (leave empty if undated draft or unknown)",
      "end": "YYYY-MM-DDTHH:mm or YYYY-MM-DD",
      "day": 1,
      "startTime": "HH:mm",
      "endTime": "HH:mm",
      "conf": "Booking / PNR confirmation code if present",
      "note": "Key details: flight seat/terminal/baggage, hotel check-in/PIN, or restaurant tips"
    }
  ],
  "menu": {
    "currency": "JPY|TWD|USD|EUR|...",
    "items": [
      {
        "name": "Traditional Chinese name (with original dish name if foreign)",
        "originalName": "Original local menu name for showing waiter",
        "category": "主餐|前菜|小點|飲品|甜點",
        "price": 1800,
        "priceText": "¥1,800",
        "recommended": true,
        "note": "Ordering tip or flavor description"
      }
    ]
  },
  "link": {
    "title": "Concise bookmark title",
    "category": "food|hike|stay|transport|guide|shopping|other",
    "summary": "Key takeaways from this link in Traditional Chinese"
  }
}
Rules:
- Only populate "menu" when the content contains restaurant dishes/prices/recommendations; otherwise set "menu": null.
- Only populate "link" when a URL was provided; otherwise set "link": null.
- For flight/train/hotel screenshots or PDFs, carefully transcribe confirmation/PNR codes, flight numbers, terminals, seats, baggage, and timestamps.
- If the trip is an Undecided Draft, use "day" (1..N) + "startTime"/"endTime"; otherwise use ISO "start"/"end".
- Context: ${tripHint}`;

  const userInstruction = `Analyze this travel artifact (filename: ${fileName || "none"}, mime: ${binaryMime || "text/plain"}, url: ${url || "none"}):\n\n${(docText || "").slice(0, 14000)}`;

  const primaryModel = llm.model || (llm.provider === "anthropic" ? "claude-3-5-haiku-latest" : (llm.provider === "gemini" ? "gemini-2.0-flash" : "gpt-4o"));
  const fallbackModel = (llm.fallbackModel || "").trim();

  async function runIngestLLM(targetModel) {
    if (!targetModel) return { ok: false, error: "NO_MODEL", message: "未指定模型" };
    try {
      if (llm.provider === "anthropic" || (!llm.baseUrl && llm.apiKey.startsWith("sk-ant-"))) {
        const contentBlocks = [];
        if (isImage && binaryB64) {
          contentBlocks.push({ type: "image", source: { type: "base64", media_type: binaryMime, data: binaryB64 } });
        } else if (isPdf && binaryB64 && binaryB64.length < 8 * 1024 * 1024) {
          contentBlocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: binaryB64 } });
        }
        contentBlocks.push({ type: "text", text: userInstruction });

        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": llm.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json"
          },
          body: JSON.stringify({
            model: targetModel,
            max_tokens: 3500,
            system: sysPrompt,
            messages: [{ role: "user", content: contentBlocks }]
          })
        });
        if (!res.ok) {
          const et = await res.text().catch(() => "");
          return { ok: false, status: res.status, error: "PROVIDER_ERROR", message: `Anthropic (${res.status}): ${et.slice(0, 180)}` };
        }
        const data = await res.json();
        const txt = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").trim();
        return txt ? { ok: true, text: txt } : { ok: false, status: 500, error: "EMPTY_REPLY", message: "模型未回傳內容" };
      }

      // Gemini native PDF inline_data support when provider === "gemini" and PDF uploaded
      if (llm.provider === "gemini" && isPdf && binaryB64 && !llm.baseUrl.includes("workers.ai")) {
        const gModel = targetModel.replace(/^models\//, "");
        const gUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(gModel)}:generateContent?key=${encodeURIComponent(llm.apiKey)}`;
        const res = await fetch(gUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: sysPrompt }] },
            contents: [{
              role: "user",
              parts: [
                { inline_data: { mime_type: "application/pdf", data: binaryB64 } },
                { text: userInstruction }
              ]
            }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 3500 }
          })
        });
        if (res.ok) {
          const data = await res.json();
          const txt = ((data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [])
            .map((p) => p.text || "").join("").trim();
          if (txt) return { ok: true, text: txt };
        }
      }

      // OpenAI-compatible path (supports image_url vision)
      const baseUrl = (llm.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
      const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
      let userContent = userInstruction;
      if (isImage && binaryB64) {
        userContent = [
          { type: "text", text: userInstruction },
          { type: "image_url", image_url: { url: `data:${binaryMime};base64,${binaryB64}` } }
        ];
      }
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Authorization": `Bearer ${llm.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: targetModel,
          temperature: 0.15,
          max_tokens: 3500,
          messages: [
            { role: "system", content: sysPrompt },
            { role: "user", content: userContent }
          ]
        })
      });
      if (!res.ok) {
        const et = await res.text().catch(() => "");
        return { ok: false, status: res.status, error: "PROVIDER_ERROR", message: `LLM (${res.status}): ${et.slice(0, 180)}` };
      }
      const data = await res.json();
      const txt = ((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
      return txt ? { ok: true, text: txt } : { ok: false, status: 500, error: "EMPTY_REPLY", message: "模型未回傳內容" };
    } catch (e) {
      return { ok: false, status: 500, error: "NETWORK_ERROR", message: e && e.message ? e.message : String(e) };
    }
  }

  let llmRes = await runIngestLLM(primaryModel);
  if (!llmRes.ok && fallbackModel && fallbackModel !== primaryModel) {
    llmRes = await runIngestLLM(fallbackModel);
  }
  if (!llmRes.ok) {
    return {
      ok: false,
      status: llmRes.status || 500,
      error: llmRes.error || "INGEST_FAILED",
      message: llmRes.message || "智慧解析失敗",
      attachment: savedVault ? savedVault.ref : null,
      link: linkObjBase
    };
  }

  let parsed = null;
  try {
    const cleaned = llmRes.text.replace(/```json\s*|```\s*/gi, "").trim();
    parsed = JSON.parse(cleaned);
  } catch (e) {
    const m = llmRes.text.match(/\{[\s\S]*\}/);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch (e2) { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return {
      ok: false,
      status: 500,
      error: "PARSE_JSON_ERROR",
      message: "AI 回傳格式無法解析為 JSON",
      raw: llmRes.text.slice(0, 1000),
      attachment: savedVault ? savedVault.ref : null,
      link: linkObjBase
    };
  }

  const outSegs = (Array.isArray(parsed.segments) ? parsed.segments : [])
    .filter((s) => s && typeof s === "object" && s.name)
    .slice(0, 12)
    .map((s) => buildManualSegment(s));

  const outMenu = parsed.menu ? sanitizeMenuPayload({ ...parsed.menu, sourceUrl: url || "" }) : null;
  if (outMenu && outSegs.length && outSegs[0].type === "restaurant" && !outSegs[0].menu) {
    outSegs[0].menu = outMenu;
  }
  if (savedVault && savedVault.ref && outSegs.length) {
    outSegs[0].attachments = sanitizeAttachmentsList([...(outSegs[0].attachments || []), savedVault.ref]);
  }

  const outLink = fetchedLink ? sanitizeLinkRef({
    url: fetchedLink.url,
    title: (parsed.link && parsed.link.title) || fetchedLink.title,
    category: (parsed.link && parsed.link.category) || "guide",
    summary: (parsed.link && parsed.link.summary) || fetchedLink.description || "",
    recommendedBy
  }) : null;

  if (apply && activeTrip) {
    if (outLink) {
      activeTrip.links = sanitizeLinksList([...(activeTrip.links || []), outLink]);
    }
    if (sid && outMenu) {
      const targetSeg = (activeTrip.segments || []).find((x) => x.sid === sid);
      if (targetSeg) {
        targetSeg.menu = outMenu;
        targetSeg.source = "manual";
      }
    } else if (outSegs.length) {
      activeTrip.segments = activeTrip.segments || [];
      for (const sg of outSegs) {
        activeTrip.segments.push(sg);
        if (isUndecidedTrip(activeTrip) && (sg.endDay || sg.day)) {
          activeTrip.days = Math.max(tripDayCount(activeTrip), sg.endDay || sg.day);
        }
      }
      activeTrip.segments.sort(segCmp);
    }
    activeTrip.updatedAt = Date.now();
    await saveStore(env, store, uid);
  }

  return {
    ok: true,
    detectedKind: parsed.detectedKind || inferredKind,
    summary: String(parsed.summary || "").trim(),
    segments: outSegs,
    menu: outMenu,
    link: outLink,
    gpx: null,
    attachment: savedVault ? savedVault.ref : null
  };
}

function buildManualSegment(s) {
  const sid = s.sid || uid();
  const type = ["flight", "hotel", "restaurant", "car", "ride", "rail", "hike", "other"].includes(s.type) ? s.type : guessType(s.name || "");
  const segName = String(s.name || "Plan").trim();
  const segAddr = s.address ? String(s.address).trim() : "";
  const segPid = s.placeId ? String(s.placeId).trim() : "";
  const segGpx = (s.gpx && typeof s.gpx === "object") ? sanitizeGpxPayload(s.gpx) : null;
  const rawMapsUrl = s.mapsUrl ? String(s.mapsUrl).trim() : "";
  const fixedMapsUrl = rawMapsUrl ? repairMapsUrl(rawMapsUrl, { name: segName, address: segAddr, placeId: segPid, gpx: segGpx, onlyNormalizeExisting: true }).slice(0, 600) : "";
  const segObj = {
    sid,
    type,
    name: segName,
    address: segAddr,
    note: s.note ? String(s.note).trim() : "",
    start: s.start ? String(s.start).slice(0, 16) : "",
    end: s.end ? String(s.end).slice(0, 16) : "",
    conf: s.conf ? String(s.conf).trim() : ("man:" + uid()),
    source: "manual",
    rating: s.rating !== undefined && s.rating !== null ? Number(s.rating) : null,
    userRatingsTotal: s.userRatingsTotal !== undefined && s.userRatingsTotal !== null ? Number(s.userRatingsTotal) : null,
    openNow: s.openNow !== undefined && s.openNow !== null ? Boolean(s.openNow) : null,
    mapsUrl: fixedMapsUrl,
    placeId: segPid
  };
  if (s.videoUrl && /^https?:\/\/\S+/i.test(String(s.videoUrl).trim())) {
    segObj.videoUrl = String(s.videoUrl).trim().slice(0, 600);
  }
  if (segGpx) {
    segObj.gpx = segGpx;
  }
  if (Array.isArray(s.attachments) && s.attachments.length) {
    const cleanAtt = sanitizeAttachmentsList(s.attachments);
    if (cleanAtt.length) segObj.attachments = cleanAtt;
  }
  if (Array.isArray(s.links) && s.links.length) {
    const cleanLinks = sanitizeLinksList(s.links);
    if (cleanLinks.length) segObj.links = cleanLinks;
  }
  if (s.menu && typeof s.menu === "object") {
    const cleanMenu = sanitizeMenuPayload(s.menu);
    if (cleanMenu) segObj.menu = cleanMenu;
  }
  const spotsIn = s.spots !== undefined ? s.spots : (s.waypoints !== undefined ? s.waypoints : (s.pins !== undefined ? s.pins : s.navPoints));
  if (Array.isArray(spotsIn) && spotsIn.length) {
    const cleanSpots = sanitizeSpotsList(spotsIn);
    if (cleanSpots.length) segObj.spots = cleanSpots;
  }
  const rt = normRouteKey(s.route);
  if (rt) segObj.route = rt;
  if (Array.isArray(s.deadlines) && s.deadlines.length) {
    const cleanDl = sanitizeDeadlinesList(s.deadlines);
    if (cleanDl.length) segObj.deadlines = cleanDl;
  }
  if (s.cost && typeof s.cost === "object") {
    const cleanCost = sanitizeCostPayload(s.cost);
    if (cleanCost) segObj.cost = cleanCost;
  }
  const ls = normLiveStatus(s.liveStatus);
  if (ls) segObj.liveStatus = ls;
  if (s.actualAt) {
    const act = String(s.actualAt).trim().slice(0, 16);
    if (act) segObj.actualAt = act;
  }
  if (s.unscheduled === true) {
    segObj.unscheduled = true;
    segObj.start = "";
    segObj.end = "";
  } else {
    if (s.day !== undefined && s.day !== null && s.day !== "") {
      const d = parseInt(s.day, 10);
      if (d >= 1) segObj.day = d;
    }
    if (s.endDay !== undefined && s.endDay !== null && s.endDay !== "") {
      const ed = parseInt(s.endDay, 10);
      if (ed > (segObj.day || 1)) segObj.endDay = ed;
    }
    const st = normTime(s.startTime);
    const et = normTime(s.endTime);
    if (st) segObj.startTime = st;
    if (et) segObj.endTime = et;
  }
  if (s.fallback && s.fallback.name) {
    const fbName = String(s.fallback.name).trim();
    const fbAddr = s.fallback.address ? String(s.fallback.address).trim() : "";
    const fbPid = s.fallback.placeId ? String(s.fallback.placeId).trim() : "";
    const fbRawUrl = s.fallback.mapsUrl ? String(s.fallback.mapsUrl).trim() : "";
    segObj.fallback = {
      name: fbName,
      address: fbAddr,
      note: s.fallback.note ? String(s.fallback.note).trim() : "",
      mapsUrl: fbRawUrl ? repairMapsUrl(fbRawUrl, { name: fbName, address: fbAddr, placeId: fbPid, onlyNormalizeExisting: true }).slice(0, 600) : "",
      rating: s.fallback.rating !== undefined && s.fallback.rating !== null ? Number(s.fallback.rating) : null,
      userRatingsTotal: s.fallback.userRatingsTotal !== undefined && s.fallback.userRatingsTotal !== null ? Number(s.fallback.userRatingsTotal) : null,
      openNow: s.fallback.openNow !== undefined && s.fallback.openNow !== null ? Boolean(s.fallback.openNow) : null,
      placeId: fbPid
    };
  }
  return segObj;
}

function dedupeSegs(segs) {
  const seen = {}, out = [];
  for (const s of segs) {
    const whenKey = s.start || ("D" + (s.day || "") + ":" + (s.startTime || ""));
    const sig = s.type + "|" + s.name + "|" + whenKey;
    const key = (s.source && s.source !== "manual") ? (s.conf || sig) : (s.conf || s.sid || sig);
    if (seen[key]) continue;
    seen[key] = 1; out.push(s);
  }
  return out.sort(segCmp);
}
function addSegment(trip, seg, store) {
  // Deleted on purpose stays deleted: if this conf was tombstoned, never re-add
  // it, whatever source is trying (calendar, Gmail, re-import).
  if (seg.conf && store && store.deletedSegs && store.deletedSegs[seg.conf]) return;
  trip.segments = trip.segments || [];
  const segSig = (s) => s.type + "|" + s.name + "|" + (s.start || ("D" + (s.day || "") + ":" + (s.startTime || "")));
  const incomingSig = segSig(seg);
  const ex = seg.conf
    ? trip.segments.find((s) => s.conf === seg.conf)
    : trip.segments.find((s) => !s.conf && s.source && s.source !== "manual" && segSig(s) === incomingSig);
  if (ex) {
    // same booking seen again: refresh the ingested copy with the richer
    // details (note, cleaned address, authoritative dates) - manual plans are NEVER touched
    if (ex.source !== "manual") {
      let changed = false;
      if (seg.note && seg.note !== ex.note) { ex.note = seg.note; changed = true; }
      if (seg.address && seg.address !== ex.address) { ex.address = seg.address; changed = true; }
      if (seg.name && seg.name !== ex.name) { ex.name = seg.name; changed = true; }
      if (seg.start && seg.start !== ex.start) {
        ex.start = seg.start;
        if (!seg.day && /^\d{4}-\d{2}-\d{2}/.test(seg.start)) {
          delete ex.day;
          delete ex.endDay;
          delete ex.startTime;
          delete ex.endTime;
        }
        changed = true;
      }
      if (seg.end && seg.end !== ex.end) {
        ex.end = seg.end;
        if (!seg.day && /^\d{4}-\d{2}-\d{2}/.test(seg.end)) {
          delete ex.endDay;
          delete ex.endTime;
        }
        changed = true;
      } else if (!seg.end && seg.start && ex.end && ex.end < ex.start) {
        delete ex.end; changed = true;
      }
      if (changed) {
        trip.segments.sort(segCmp);
        trip.updatedAt = Date.now();
      }
    }
    return;
  }
  trip.segments.push(seg);
  trip.segments.sort(segCmp);
  trip.updatedAt = Date.now();
}
// Same-day plans order by their TIME, which lives in the note ("TP1328
// OPO-LGW 09:00-11:20", "18:00-21:30 · dinner"): first clock time found is
// the sort key, no time = midday. When neither side has a time, travel logic
// breaks the tie: flight, then transfers, then hotel, then the rest.
function segSortKey(s) {
  if (!s || s.unscheduled) return "9999-12-31T23:59";
  if (s.start && /^\d{4}-\d{2}-\d{2}/.test(s.start)) {
    const tm = /[T\s](\d{1,2}):(\d{2})/.exec(s.start);
    if (tm) {
      return s.start.slice(0, 10) + "T" + ("0" + tm[1]).slice(-2) + ":" + tm[2];
    }
    const m = /([01]?\d|2[0-3]):([0-5]\d)/.exec(s.note || "");
    return s.start.slice(0, 10) + "T" + (m ? ("0" + m[1]).slice(-2) + ":" + m[2] : "12:00");
  }
  if (s.day) {
    const dayPad = String(Math.max(1, parseInt(s.day, 10) || 1)).padStart(4, "0");
    const tm = /^(\d{1,2}):(\d{2})/.exec(s.startTime || "") || /([01]?\d|2[0-3]):([0-5]\d)/.exec(s.note || "");
    return "0000-" + dayPad + "T" + (tm ? ("0" + tm[1]).slice(-2) + ":" + tm[2] : "12:00");
  }
  return "9999-12-31T23:59";
}
const SEG_RANK = { flight: 0, rail: 1, car: 2, ride: 3, hike: 4, hotel: 5, restaurant: 6 };
function segCmp(a, b) {
  const ka = segSortKey(a), kb = segSortKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : (SEG_RANK[a.type] !== undefined ? SEG_RANK[a.type] : 7) - (SEG_RANK[b.type] !== undefined ? SEG_RANK[b.type] : 7);
}
function findTripForDate(store, dateISO) {
  return Object.values(store.trips).find((t) => t.start && t.end && dateISO >= t.start && dateISO <= t.end);
}
// "Funchal" must land in a trip called "Madeira": geocode the booking's city
// once (free geocoder, cached in the store) so island/region names match too.
async function cityGeo(store, city) {
  const key = normCity(city);
  if (!key) return null;
  store.geoCache = store.geoCache || {};
  if (store.geoCache[key] !== undefined) return store.geoCache[key];
  const g = await geocodeName(city);
  return (store.geoCache[key] = g ? { name: g.name || "", admin1: g.admin1 || "", country: g.country || "" } : null);
}
function cityMatchesTrip(t, city, geo) {
  const cityN = normCity(city);
  if (!cityN) return false;
  const dest = normCity(t.to) + " " + normCity(t.label);
  if (dest.includes(cityN)) return true;
  if (normCity(t.to).length > 2 && cityN.includes(normCity(t.to))) return true;
  return !!(geo && ((geo.admin1 && geo.admin1.length > 2 && dest.includes(normCity(geo.admin1)))
    || (geo.name && dest.includes(normCity(geo.name)))));
}
// Date decides, destination referees: of the trips covering the date, prefer
// the one matching the booking's city, so overlapping trips don't steal each
// other's hotels.
async function findTripForSeg(store, seg, city) {
  const covering = Object.values(store.trips).filter((t) => t.start && t.end && seg.start >= t.start && seg.start <= t.end);
  if (covering.length > 1 && city) {
    const geo = await cityGeo(store, city);
    const m = covering.find((t) => cityMatchesTrip(t, city, geo));
    if (m) return m;
  }
  return covering[0];
}
// For deliberately forwarded emails WITHOUT dates (e.g. "the hotel sent you a
// message"): file by destination - the next trip matching the city, else the
// most recent past one.
async function findTripByCity(store, city) {
  if (!normCity(city)) return null;
  const geo = await cityGeo(store, city);
  const matches = Object.values(store.trips)
    .filter((t) => t.start && cityMatchesTrip(t, city, geo))
    .sort((a, b) => ((a.start || "") < (b.start || "") ? -1 : 1));
  const today = new Date().toISOString().slice(0, 10);
  return matches.find((t) => (t.end || t.start) >= today) || matches.pop() || null;
}
function guessType(s) {
  s = s.toLowerCase();
  if (/flight|airlines?|\b[a-z]{2}\d{2,4}\b/.test(s)) return "flight";
  if (/hotel|airbnb|booking|stay|inn|resort|山屋|山莊/.test(s)) return "hotel";
  if (/car|rental|hertz|avis|sixt/.test(s)) return "car";
  if (/uber|bolt|ride|pickup|driver|transfer/.test(s)) return "ride";
  if (/train|rail|sncf|trenitalia|shinkansen|jr/.test(s)) return "rail";
  if (/hike|hiking|trail|trek|summit|peak|mountain|gpx|climb|登山|步道|百岳|古道|縱走|健行/.test(s)) return "hike";
  if (/restaurant|cafe|coffee|dining|bistro|dinner|lunch|bar|food|ramen|sushi|table|resy|opentable|tabelog|bbq|steak|pizza|michelin/.test(s)) return "restaurant";
  return "other";
}
function norm(d) { return d ? String(d).slice(0, 10) : ""; }
// Strip map links / HTML from calendar fields; keep the human-readable part.
function cleanLoc(s) { return (s || "").replace(/https?:\/\/\S+/g, "").replace(/[\s,\u00b7|\u2013-]+$/g, "").trim(); }
function cleanDesc(s) {
  return (s || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, "").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
}
// The one line a traveller needs on the card: time of day + the useful part
// of the description (door codes, flight numbers, who/what - not the essay).
function evNote(ev) {
  const bits = [];
  const st = ev.start && ev.start.dateTime, en = ev.end && ev.end.dateTime;
  if (st) bits.push(st.slice(11, 16) + (en ? "-" + en.slice(11, 16) : ""));
  const d = cleanDesc(ev.description);
  if (d) bits.push(d.length > 160 ? d.slice(0, 157) + "\u2026" : d);
  return bits.join(" \u00b7 ");
}
// A real YYYY-MM-DD, not just a non-empty string. The app validates dates,
// but POST /trips stores whatever it is handed, so anything reading dates back
// out (ICS feed, calendar write) must not assume they parse.
function normTime(t) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(t || "").trim());
  return m ? `${m[1]}:${m[2]}` : "";
}
function isDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || "")) return false;
  const dt = new Date(s + "T00:00:00Z");
  return !isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === s;
}
function addDaysISO(iso, delta) {
  if (!isDate(iso)) return iso;
  const dt = new Date(iso + "T00:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}
function addDay(iso) { return addDaysISO(iso, 1); }
function dayCountISO(s, e) {
  if (!isDate(s) || !isDate(e)) return 1;
  return Math.max(1, Math.round((new Date(e + "T00:00:00Z") - new Date(s + "T00:00:00Z")) / 86400000) + 1);
}
function isUndecidedTrip(t) { return Boolean(t && (t.dateUndecided || !isDate(t.start) || !isDate(t.end))); }
function tripDayCount(t) {
  if (!t) return 1;
  if (!isUndecidedTrip(t)) return dayCountISO(t.start, t.end);
  const segMax = (t.segments || []).reduce((mx, s) => Math.max(mx, s.endDay || s.day || 0), 0);
  return Math.max(1, parseInt(t.days, 10) || 0, segMax || 0);
}
function cmpTripsByDate(a, b) {
  const au = isUndecidedTrip(a), bu = isUndecidedTrip(b);
  if (au !== bu) return au ? 1 : -1;
  if (au && bu) return (b.updatedAt || 0) - (a.updatedAt || 0);
  return (a.start || "") < (b.start || "") ? -1 : (a.start || "") > (b.start || "") ? 1 : 0;
}
function clampDraftSegments(t, maxDays) {
  const limit = Math.max(1, parseInt(maxDays, 10) || 1);
  t.segments = (t.segments || []).map((s) => {
    if (s && s.unscheduled) {
      s.start = ""; s.end = "";
      delete s.day; delete s.endDay; delete s.startTime; delete s.endTime;
      return s;
    }
    if (s.day) s.day = Math.min(limit, Math.max(1, parseInt(s.day, 10) || 1));
    if (s.endDay) {
      const clampedEnd = Math.min(limit, Math.max(s.day || 1, parseInt(s.endDay, 10) || 1));
      if (clampedEnd > (s.day || 1)) {
        s.endDay = clampedEnd;
      } else {
        delete s.endDay;
      }
    }
    return s;
  }).sort(segCmp);
}
function mapSegToDate(s, startISO, maxDays) {
  if (s && s.unscheduled) {
    s.start = ""; s.end = "";
    delete s.day; delete s.endDay; delete s.startTime; delete s.endTime;
    return s;
  }
  if (s.source && s.source !== "manual" && s.origStart) {
    s.start = s.origStart;
    s.end = s.origEnd || "";
    if (isDate(s.start.slice(0, 10)) && isDate(startISO)) {
      s.day = Math.max(1, dayCountISO(startISO, s.start.slice(0, 10)));
    }
    if (s.end && isDate(s.end.slice(0, 10)) && isDate(startISO)) {
      const origEd = Math.max(s.day || 1, dayCountISO(startISO, s.end.slice(0, 10)));
      if (origEd > (s.day || 1)) s.endDay = origEd; else delete s.endDay;
    } else {
      delete s.endDay;
    }
    delete s.origStart;
    delete s.origEnd;
    return s;
  }
  const limit = Math.max(1, parseInt(maxDays, 10) || 1);
  const d = Math.min(limit, Math.max(1, parseInt(s.day, 10) || 1));
  const sDate = addDaysISO(startISO, d - 1);
  const st = normTime(s.startTime) || (/[T\s]([01]\d|2[0-3]):([0-5]\d)/.test(s.start || "") ? s.start.slice(11, 16) : "");
  const ed = s.endDay ? Math.min(limit, Math.max(d, parseInt(s.endDay, 10) || d)) : d;
  const et = normTime(s.endTime) || (/[T\s]([01]\d|2[0-3]):([0-5]\d)/.test(s.end || "") ? s.end.slice(11, 16) : "");
  s.day = d;
  if (ed > d) s.endDay = ed; else delete s.endDay;
  s.start = st ? `${sDate}T${st}` : sDate;
  if (ed > d || et) {
    // Overnight time on same date (e.g., 22:00 -> 08:00) rolls checkout cleanly to next morning.
    const eDate = (ed === d && st && et && et < st) ? addDaysISO(sDate, 1) : addDaysISO(startISO, ed - 1);
    s.end = et ? `${eDate}T${et}` : eDate;
  } else {
    s.end = "";
  }
  return s;
}
function convertSegToUndecided(s, oldStart, maxDays) {
  if (s && s.unscheduled) {
    s.start = ""; s.end = "";
    delete s.day; delete s.endDay; delete s.startTime; delete s.endTime;
    return s;
  }
  const limit = Math.max(1, parseInt(maxDays, 10) || 1);
  if (s.source && s.source !== "manual") {
    if (s.start && !s.origStart) s.origStart = s.start;
    if (s.end && !s.origEnd) s.origEnd = s.end;
  }
  if (s.start && isDate(s.start.slice(0, 10)) && isDate(oldStart)) {
    s.day = Math.min(limit, Math.max(1, dayCountISO(oldStart, s.start.slice(0, 10))));
  } else {
    s.day = Math.min(limit, Math.max(1, parseInt(s.day, 10) || 1));
  }
  const st = normTime((/[T\s](\d{2}:\d{2})/.exec(s.start || "") || [])[1] || s.startTime);
  const et = normTime((/[T\s](\d{2}:\d{2})/.exec(s.end || "") || [])[1] || s.endTime);
  if (s.end && isDate(s.end.slice(0, 10)) && isDate(oldStart)) {
    const ed = Math.min(limit, Math.max(s.day, dayCountISO(oldStart, s.end.slice(0, 10))));
    if (ed > s.day) s.endDay = ed; else delete s.endDay;
  } else if (s.endDay) {
    const ed = Math.min(limit, Math.max(s.day, parseInt(s.endDay, 10) || s.day));
    if (ed > s.day) s.endDay = ed; else delete s.endDay;
  }
  if (st) s.startTime = st; else delete s.startTime;
  if (et) s.endTime = et; else delete s.endTime;
  s.start = "";
  s.end = "";
  return s;
}
function applyStartDateToTrip(t, startISO, customEndISO) {
  const oldStart = t.start;
  const wasDated = !isUndecidedTrip(t) && isDate(oldStart);
  const days = tripDayCount(t);
  t.start = startISO;
  t.end = (customEndISO && isDate(customEndISO) && customEndISO >= startISO) ? customEndISO : addDaysISO(startISO, days - 1);
  t.dateUndecided = false;
  t.days = dayCountISO(t.start, t.end);
  t.segments = (t.segments || []).map((s) => {
    if (wasDated) convertSegToUndecided(s, oldStart, t.days);
    return mapSegToDate(s, startISO, t.days);
  }).sort(segCmp);
  if (t.dayRoutes && typeof t.dayRoutes === "object") {
    const mapped = {};
    for (const [k, vRaw] of Object.entries(t.dayRoutes)) {
      const v = normRouteKey(vRaw);
      if (!v) continue;
      const m = /^D?(\d+)$/i.exec(String(k).trim());
      if (m) {
        const dIdx = Math.min(t.days, Math.max(1, parseInt(m[1], 10) || 1));
        mapped[addDaysISO(startISO, dIdx - 1)] = v;
      } else if (isDate(k) && wasDated && isDate(oldStart)) {
        const dIdx = Math.min(t.days, Math.max(1, dayCountISO(oldStart, k)));
        mapped[addDaysISO(startISO, dIdx - 1)] = v;
      } else if (isDate(k)) {
        mapped[k] = v;
      }
    }
    if (Object.keys(mapped).length) t.dayRoutes = mapped;
    else delete t.dayRoutes;
  }
  t.updatedAt = Date.now();
  return t;
}
function convertTripToUndecided(t, daysVal) {
  const oldStart = t.start;
  const prevDays = tripDayCount(t);
  const days = Math.max(1, parseInt(daysVal, 10) || prevDays);
  t.segments = (t.segments || []).map((s) => convertSegToUndecided(s, oldStart, days)).sort(segCmp);
  if (t.dayRoutes && typeof t.dayRoutes === "object") {
    const rev = {};
    for (const [k, vRaw] of Object.entries(t.dayRoutes)) {
      const v = normRouteKey(vRaw);
      if (!v) continue;
      if (isDate(k) && isDate(oldStart)) {
        const dIdx = Math.min(days, Math.max(1, dayCountISO(oldStart, k)));
        rev["D" + dIdx] = v;
      } else if (/^D?\d+$/i.test(String(k).trim())) {
        const dIdx = Math.min(days, Math.max(1, parseInt(String(k).replace(/^D/i, ""), 10) || 1));
        rev["D" + dIdx] = v;
      }
    }
    if (Object.keys(rev).length) t.dayRoutes = rev;
    else delete t.dayRoutes;
  }
  t.start = "";
  t.end = "";
  t.dateUndecided = true;
  t.days = days;
  t.updatedAt = Date.now();
  return t;
}
function sig(t) { return [t.from, t.to, t.start, t.end].join("|").toLowerCase(); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function b64(s) { return decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/")))); }

function randHex(bytes) {
  const b = new Uint8Array(bytes); crypto.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
}
// Anonymous install count. Fires exactly ONCE per instance, the moment its
// password is first set (the one universal "this is now a real install"
// moment). The wire body is { id } and NOTHING else - no trip, no key, no
// email, no IP beyond what Cloudflare's own edge logs already keep for any
// request. `id` is 128 random bits generated by THIS instance and stored in
// its own KV; it cannot be reversed to anything about you or your trips, and
// exists only so a re-run of setup can't be double-counted. Full mechanics
// and the exact code that receives this ping: counter/counter-worker.js.
//
// Off by default: with TELEMETRY_URL blank (see wrangler.toml), this
// function returns immediately and no network call is ever made. Blank that
// line (or delete this whole block) to opt any instance out completely -
// nothing else in the app depends on it.
async function pingInstallCount(env) {
  try {
    const dest = env.TELEMETRY_URL || "";
    if (!dest) return;
    let id = await env.TRIPS.get("install_id");
    if (!id) { id = randHex(16); await env.TRIPS.put("install_id", id); }
    await fetch(dest.replace(/\/+$/, "") + "/ping", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
    });
  } catch (e) { /* a counter hiccup must never affect setup */ }
}
// Weekly rotating snapshot (4 slots = ~a month of history). Runs Sundays only.
async function maybeSnapshot(env) {
  try {
    if (new Date().getUTCDay() !== 0) return;
    const raw = await env.TRIPS.get("store");
    if (!raw) return;
    const slot = Math.floor(Date.now() / (7 * 86400000)) % 4;
    await env.TRIPS.put("backup:" + slot, JSON.stringify({ at: Date.now(), raw }));
  } catch (e) { console.error("snapshot", e); }
}
function hesc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
// The companion page: everything a travel buddy needs, nothing they can break.
function shareTripHtml(t, shareOpts = {}, sharePageUrl = "") {
  const segs = (t.segments || []).slice().sort(segCmp);
  const undecided = isUndecidedTrip(t);
  const hideSens = Boolean(shareOpts.hideSensitive || (t.shareOpts && t.shareOpts.hideSensitive));
  const fullCostSum = computeTripCostSummary(t);
  const shareCostSum = hideSens
    ? { hasCosts: false, byCurrency: {}, cashOnlyCount: fullCostSum.cashOnlyCount, cashOnlySegments: fullCostSum.cashOnlySegments, hasCashOnly: fullCostSum.hasCashOnly, days: {} }
    : fullCostSum;
  const fmtDurShort = (sec) => {
    const m = Math.round((sec || 0) / 60);
    if (!m) return "";
    const h = Math.floor(m / 60), r = m % 60;
    return h ? (h + "h " + (r < 10 ? "0" : "") + r + "m") : (r + "m");
  };
  const gpxSparkline = (g) => {
    const rawPts = (g && Array.isArray(g.tracks)) ? g.tracks.flat().filter((p) => Array.isArray(p) && p[2] !== null && p[2] !== undefined) : [];
    if (rawPts.length < 2) return "";
    const maxPts = 60;
    let pts = rawPts;
    if (rawPts.length > maxPts) {
      const step = (rawPts.length - 1) / (maxPts - 1);
      pts = [];
      for (let i = 0; i < maxPts; i++) pts.push(rawPts[Math.min(rawPts.length - 1, Math.round(i * step))]);
    }
    const distMax = Math.max(0.01, g.distanceKm || pts[pts.length - 1][3] || 1);
    const eles = pts.map((p) => Number(p[2]));
    const minE = Math.min(...eles), maxE = Math.max(...eles);
    const spanE = Math.max(10, maxE - minE);
    const w = 320, h = 44;
    const coords = pts.map((p) => {
      const x = ((Number(p[3]) || 0) / distMax) * w;
      const y = h - 4 - ((Number(p[2]) - minE) / spanE) * (h - 8);
      return x.toFixed(1) + "," + y.toFixed(1);
    }).join(" ");
    return '<svg class="gpx-svg" viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none">'
      + '<polyline fill="none" stroke="#0D9488" stroke-width="2" points="' + coords + '"/></svg>';
  };
  const fmtDateShort = (iso) => {
    if (!iso) return "";
    const parts = String(iso).slice(0, 10).split("-");
    return parts.length === 3 ? (Number(parts[1]) + "月" + Number(parts[2]) + "日") : iso;
  };
  const fmtWeekday = (iso) => {
    if (!iso || iso.length < 10) return "";
    const d = new Date(iso.slice(0, 10) + "T12:00:00Z");
    return ["週日", "週一", "週二", "週三", "週四", "週五", "週六"][d.getUTCDay()] || "";
  };
  const fmtShareWhen = (s) => {
    if (s.unscheduled) return "未定時間";
    if (s.start) {
      const sd = s.start.slice(0, 10), st = s.start.length > 10 ? s.start.slice(11, 16) : "";
      if (!s.end || s.end === s.start) return fmtDateShort(sd) + (st ? " " + st : "");
      const ed = s.end.slice(0, 10), et = s.end.length > 10 ? s.end.slice(11, 16) : "";
      if (sd === ed) return (st || fmtDateShort(sd)) + (et && et !== st ? " – " + et : "");
      return fmtDateShort(sd) + (st ? " " + st : "") + " – " + fmtDateShort(ed) + (et ? " " + et : "");
    }
    if (s.day) {
      return "第 " + s.day + (s.endDay && s.endDay > s.day ? "–" + s.endDay : "") + " 天"
        + (s.startTime ? " " + s.startTime + (s.endTime ? "–" + s.endTime : "") : "");
    }
    return "";
  };
  const typeNames = { flight: "航班", hotel: "住宿", restaurant: "餐廳", rail: "鐵路", car: "租車", ride: "接駁", hike: "健行", other: "景點" };
  const typeColors = { flight: "#1E40FF", hotel: "#7C3AED", restaurant: "#D97706", rail: "#0284C7", car: "#059669", ride: "#4F46E5", hike: "#0D9488", other: "#FF5A35" };
  const typeIcons = {
    flight: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/></svg>',
    hotel: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/></svg>',
    restaurant: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/></svg>',
    rail: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="16" x="4" y="3" rx="2"/><path d="M4 11h16"/><path d="M12 3v8"/><path d="m8 19-2 3"/><path d="m18 22-2-3"/><path d="M8 15h.01"/><path d="M16 15h.01"/></svg>',
    car: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/></svg>',
    ride: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="3"/><path d="M12 22V8"/><path d="M5 12H2a10 10 0 0 0 20 0h-3"/></svg>',
    hike: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m8 3 4 8 5-5 5 15H2L8 3z"/></svg>',
    other: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>'
  };

  // Extract first GPX coordinates if available for instant pinpoint weather
  let gpxCoord = null;
  for (const s of segs) {
    const pt = s.gpx && Array.isArray(s.gpx.tracks) && s.gpx.tracks[0] && s.gpx.tracks[0][0];
    if (Array.isArray(pt) && typeof pt[0] === "number" && typeof pt[1] === "number") {
      gpxCoord = { lat: pt[0], lon: pt[1] };
      break;
    }
  }

  const tripRoutes = collectTripRoutes(segs);
  const shareDayRoutes = sanitizeDayRoutes(t.dayRoutes, t);
  const initDrCount = Object.keys(shareDayRoutes).length;
  const baseRoute = (t.activeRoute && tripRoutes.includes(t.activeRoute)) ? t.activeRoute : "";
  const initRoute = initDrCount ? "__perday__" : (baseRoute || "all");

  // Group segments by day key (YYYY-MM-DD, Day N, or "tbd" unscheduled pocket)
  const dayGroups = [];
  const dayMap = new Map();
  segs.forEach((s, idx) => {
    const isUnsched = Boolean(s.unscheduled || (undecided && !s.day) || (!undecided && !s.start));
    const dk = isUnsched ? "tbd" : (undecided ? ("D" + (s.day || 1)) : String(s.start).slice(0, 10));
    if (!dayMap.has(dk)) {
      const grp = { key: dk, items: [] };
      dayMap.set(dk, grp);
      dayGroups.push(grp);
    }
    dayMap.get(dk).items.push({ s, idx, isUnsched });
  });
  dayGroups.sort((a, b) => {
    if (a.key === "tbd" && b.key !== "tbd") return 1;
    if (b.key === "tbd" && a.key !== "tbd") return -1;
    return 0;
  });

  const renderItem = ({ s, idx, isUnsched }) => {
    const when = fmtShareWhen(s);
    const typeKey = typeNames[s.type] ? s.type : "other";
    const typeLabel = typeNames[typeKey] || s.type || "行程";
    const col = typeColors[typeKey] || "#FF5A35";
    const ico = typeIcons[typeKey] || typeIcons.other;
    const rawAddr = String(s.address || "");
    const addrText = rawAddr.replace(/https?:\/\/\S+/g, "").replace(/[-\u2013\u00b7|,\s]+$/, "").trim();
    const mapsUrl = repairMapsUrl(s.mapsUrl, { name: s.name, address: s.address, placeId: s.placeId, gpx: s.gpx });

    let gpxHtml = "";
    if (s.gpx && s.gpx.distanceKm) {
      const g = s.gpx;
      const durSec = g.movingSec || g.totalSec || Math.round((g.estSec || 0) * (g.paceFactor || 1));
      const durStr = fmtDurShort(durSec);
      const ef = calcGpxEffort(g);
      gpxHtml = '<div class="gpx-box">'
        + '<div class="gpx-chips">'
        + '<span>📏 ' + Number(g.distanceKm).toFixed(1) + ' km</span>'
        + '<span>⛰️ +' + Math.round(g.gainM || 0) + 'm / -' + Math.round(g.lossM || 0) + 'm</span>'
        + (g.maxEleM !== null && g.maxEleM !== undefined ? '<span>🔺 ' + Math.round(g.maxEleM) + 'm</span>' : '')
        + (durStr ? '<span>⏱️ ' + (g.hasTimestamps ? '' : '~') + durStr + '</span>' : '')
        + (ef.ep ? '<span>⚡ EP ' + ef.ep.toFixed(1) + (ef.epPerHour !== null ? ' · ' + ef.epPerHour.toFixed(1) + ' EP/h' : '') + '</span>' : '')
        + '</div>'
        + gpxSparkline(g)
        + '</div>';
    }
    let menuHtml = "";
    if (s.menu && Array.isArray(s.menu.items) && s.menu.items.length) {
      const pre = s.menu.items.filter((it) => (it.qty || 0) > 0);
      const showItems = pre.length ? pre : s.menu.items.slice(0, 5);
      const cur = s.menu.currency ? (hesc(s.menu.currency) + " ") : "";
      const est = pre.reduce((acc, it) => acc + (Number(it.price) || 0) * (it.qty || 0), 0);
      menuHtml = '<div class="menu-box">'
        + '<div class="menu-hdr">🍽️ ' + (pre.length ? ('已預選 (' + pre.length + ' 項' + (est > 0 ? ' · ' + cur + est : '') + ')') : ('菜單 (' + s.menu.items.length + ' 道)')) + '</div>'
        + showItems.map((it) => '<div class="menu-row"><span>' + (it.recommended ? '⭐ ' : '') + hesc(it.name) + (it.qty ? ' <b>×' + it.qty + '</b>' : '') + (it.forWhom ? ' (' + hesc(it.forWhom) + ')' : '') + '</span>'
          + '<span>' + (it.price != null ? cur + it.price : hesc(it.priceText || '')) + '</span></div>').join("")
        + '</div>';
    }
    let fbHtml = "";
    if (s.fallback && s.fallback.name) {
      fbHtml = '<div class="fb-box"><span class="fb-tag">🛡️ 備案</span> <b>' + hesc(s.fallback.name) + '</b>'
        + (s.fallback.address ? ' · ' + hesc(s.fallback.address) : '')
        + (s.fallback.note ? '<div class="fb-note">' + hesc(s.fallback.note) + '</div>' : '')
        + '</div>';
    }
    const shareAtts = (arr) => (Array.isArray(arr) ? arr : []).filter((a) => a && (hideSens ? (a.kind !== "ticket" && a.kind !== "pass") : ((a.kind !== "ticket" && a.kind !== "pass") || a.shareable === true || a.kind === "pass")) && t.shareToken);
    const renderAttGroup = (arr) => {
      if (!arr.length) return "";
      const pills = [], players = [];
      arr.forEach((a) => {
        const href = '/t/' + encodeURIComponent(t.shareToken) + '/files/' + encodeURIComponent(a.id);
        const mm = String(a.mime || "").toLowerCase();
        if (mm.startsWith("video/") || a.kind === "video") {
          players.push('<div class="media-wrap"><div class="media-lbl">🎬 ' + hesc(a.name) + '</div><video class="media-player" controls playsinline preload="metadata" src="' + href + '"></video></div>');
        } else if (mm.startsWith("audio/") || a.kind === "audio") {
          players.push('<div class="media-wrap"><div class="media-lbl">🎙️ ' + hesc(a.name) + '</div><audio class="media-audio" controls preload="metadata" src="' + href + '"></audio></div>');
        } else {
          const ico = (a.kind === "ticket" || a.kind === "pass") ? "🎫 " : "📎 ";
          pills.push('<a class="att-pill' + ((a.kind === "ticket" || a.kind === "pass") ? ' tkt' : '') + '" href="' + href + '" target="_blank" rel="noopener">' + ico + hesc(a.name) + '</a>');
        }
      });
      return (pills.length ? '<div class="att-row">' + pills.join("") + '</div>' : '') + players.join("");
    };
    const segAttHtml = renderAttGroup(shareAtts(s.attachments));

    let videoHtml = "";
    if (s.videoUrl) {
      const ytM = String(s.videoUrl).match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/);
      if (ytM) {
        const yid = ytM[1];
        videoHtml = '<div class="vid-card" data-ytid="' + hesc(yid) + '">'
          + '<img src="https://i.ytimg.com/vi/' + hesc(yid) + '/hqdefault.jpg" alt="路線影片縮圖" loading="lazy">'
          + '<button type="button" class="vid-play">▶ 觀看實景 / 路線影片</button>'
          + '</div>';
      } else {
        videoHtml = '<div class="att-row"><a class="att-pill" href="' + hesc(s.videoUrl) + '" target="_blank" rel="noopener">🎬 觀看路線影片 ↗</a></div>';
      }
    }

    const segLogs = (Array.isArray(t.logs) ? t.logs : []).filter((lg) => lg && lg.shareable !== false && lg.sid && lg.sid === s.sid);
    const segLogsHtml = segLogs.map((lg) => {
      const tagMap = { avoid: "⚠️ 避坑提醒", tip: "💡 隨行心得", highlight: "⭐ 推薦亮點" };
      return '<div class="log-box ' + hesc(lg.tag || "tip") + '">'
        + '<div class="log-tag">' + (tagMap[lg.tag] || "💡 隨行紀錄") + '</div>'
        + (lg.text ? '<div class="log-txt">' + hesc(lg.text) + '</div>' : '')
        + renderAttGroup(shareAtts(lg.media))
        + '</div>';
    }).join("");

    const startAttr = hesc(s.start || "");
    const endAttr = hesc(s.end || "");
    const segRoute = normRouteKey(s.route);
    const routeBadgeHtml = segRoute
      ? '<span class="r-badge ' + routeCls(segRoute) + '">' + hesc(shareRouteLabel(segRoute) || segRoute) + '</span>'
      : "";
    const unschedBadgeHtml = isUnsched ? '<span class="r-badge tbd">📌 未定</span>' : "";
    const liveBadgeHtml = s.liveStatus === "done"
      ? '<span class="r-badge" style="background:rgba(27,138,87,.14);color:#1B8A57">✅ 已完成</span>'
      : (s.liveStatus === "skipped" ? '<span class="r-badge" style="background:rgba(94,86,72,.14);color:#5E5648">⏭️ 略過</span>' : "");
    const sc = s.cost ? sanitizeCostPayload(s.cost) : null;
    const isCashOnlySeg = Boolean(sc && sc.paymentMethod === "cash_only");
    const cashBadgeHtml = isCashOnlySeg ? '<span class="cash-pill">💵 僅收現金</span>' : '';
    let metaSensHtml = "";
    if (!hideSens) {
      const bits = [];
      if (s.conf && !/^(man:|seed|gcal:)/.test(s.conf)) bits.push('🔑 ' + hesc(s.conf));
      if (sc && sc.amount > 0) {
        const ppTxt = (sc.perPerson != null && sc.pax > 1) ? (' (' + sc.perPerson + '×' + sc.pax + '人)') : '';
        bits.push('💰 ' + hesc(sc.currency) + ' ' + Math.round(sc.amount).toLocaleString() + ppTxt);
      }
      if (sc && sc.note) bits.push('💬 ' + hesc(sc.note));
      if (bits.length) metaSensHtml = '<div class="a" style="margin-top:4px;font-family:var(--mono);font-size:13.5px">' + bits.join(' · ') + '</div>';
    }
    const costAttrs = ' data-cost-amt="' + ((!hideSens && sc) ? sc.amount : 0) + '"'
      + ' data-cost-cur="' + ((!hideSens && sc) ? hesc(sc.currency) : "") + '"'
      + ' data-cost-paid="' + ((!hideSens && sc) ? sc.paidAmount : 0) + '"'
      + ' data-cost-status="' + (sc ? hesc(sc.status) : "") + '"'
      + ' data-cost-method="' + (sc && sc.paymentMethod ? hesc(sc.paymentMethod) : "") + '"';
    const wxSlot = s.start ? ('<span class="wx-slot" data-wx-at="' + hesc(s.start) + '" data-seg-type="' + hesc(typeKey) + '"></span>') : '';
    const dualWhenSlot = s.start && s.start.length > 10 ? '<div class="opp-dual" data-dual-at="' + hesc(s.start) + '"></div>' : '';
    const cardInnerHtml = (isInDeck) => '<div class="' + (isInDeck ? ('sdeck-card' + (segRoute === "rain" ? ' is-rain-card' : '')) : ('tl-card' + (segRoute ? ' is-alt-route' : ''))) + '" data-sdeckcard="1" data-segroute="' + hesc(segRoute) + '"' + costAttrs + '>'
      + '<div class="card-head">'
      + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><span class="t-badge" style="color:' + col + ';background:' + col + '18">' + hesc(typeLabel) + '</span>' + routeBadgeHtml + cashBadgeHtml + (isInDeck && when ? '<span class="deck-when-inline">' + hesc(when) + '</span>' : '') + (isInDeck ? wxSlot : '') + unschedBadgeHtml + liveBadgeHtml + '</div>'
      + (isInDeck ? '' : ((when ? '<span class="mob-when">' + hesc(when) + '</span>' : '') + '<span class="mob-rt" data-rt-pill-m></span>'))
      + '</div>'
      + (isInDeck || !wxSlot ? '' : '<div class="mob-wx">' + wxSlot + '</div>')
      + (isInDeck ? '' : '<div class="rt-prog" data-rt-prog></div>')
      + '<div class="ttl">' + hesc(s.name || "行程項目") + '</div>'
      + (s.note ? '<div class="n">' + hesc(s.note) + '</div>' : '')
      + metaSensHtml
      + (addrText || mapsUrl ? '<div class="a">' + (addrText ? '<span>📍 ' + hesc(addrText) + '</span>' : '') + (mapsUrl ? ' <a class="map-link" href="' + hesc(mapsUrl) + '" target="_blank" rel="noopener">導航 ↗</a>' : '') + '</div>' : '')
      + (Array.isArray(s.spots) && s.spots.length ? '<div class="spots-row">' + s.spots.filter((sp) => sp && (sp.name || sp.address || sp.mapsUrl)).map((sp) => {
          const su = spotMapsUrl(sp);
          const lbl = sp.name || sp.address || "導航點";
          const tip = [sp.address, sp.note].filter(Boolean).join(" · ");
          return su
            ? '<a class="map-link" href="' + hesc(su) + '" target="_blank" rel="noopener"' + (tip ? ' title="' + hesc(tip) + '"' : '') + '>📍 ' + hesc(lbl) + ' ↗</a>'
            : '<span class="map-link"' + (tip ? ' title="' + hesc(tip) + '"' : '') + '>📍 ' + hesc(lbl) + '</span>';
        }).join("") + '</div>' : '')
      + fbHtml + gpxHtml + videoHtml + menuHtml + segAttHtml + segLogsHtml
      + '</div>';
    return { s, idx, col, ico, typeLabel, when, startAttr, endAttr, segRoute, wxSlot, dualWhenSlot, cardInnerHtml };
  };

  const segShareTimeWin = (s) => {
    if (!s || s.type === "hotel") return { isSpan: true, sMin: 0, eMin: 0 };
    let sH = null, sM = null, eH = null, eM = null;
    if (undecided) {
      if (s.endDay && parseInt(s.endDay, 10) > (parseInt(s.day, 10) || 1)) return { isSpan: true, sMin: 0, eMin: 0 };
      const mS = /^(\d{1,2}):(\d{2})/.exec(String(s.startTime || ""));
      if (!mS) return { isSpan: true, sMin: 0, eMin: 0 };
      sH = parseInt(mS[1], 10); sM = parseInt(mS[2], 10);
      const mE = /^(\d{1,2}):(\d{2})/.exec(String(s.endTime || ""));
      if (mE) { eH = parseInt(mE[1], 10); eM = parseInt(mE[2], 10); }
    } else {
      const stStr = String(s.start || "");
      if (stStr.length < 16) return { isSpan: true, sMin: 0, eMin: 0 };
      const enStr = String(s.end || "");
      if (enStr.length >= 10 && enStr.slice(0, 10) !== stStr.slice(0, 10)) return { isSpan: true, sMin: 0, eMin: 0 };
      const mDs = /T(\d{2}):(\d{2})/.exec(stStr);
      if (!mDs) return { isSpan: true, sMin: 0, eMin: 0 };
      sH = parseInt(mDs[1], 10); sM = parseInt(mDs[2], 10);
      const mDe = /T(\d{2}):(\d{2})/.exec(enStr);
      if (mDe) { eH = parseInt(mDe[1], 10); eM = parseInt(mDe[2], 10); }
    }
    const sMin = sH * 60 + sM;
    const eMin = (eH !== null && (eH * 60 + eM) > sMin) ? (eH * 60 + eM) : Math.min(1440, sMin + 90);
    return { isSpan: false, sMin, eMin };
  };

  const groupShareSlots = (entries) => {
    if (entries.length < 2) return entries.map((e) => ({ kind: "single", entry: e }));
    const slots = [];
    let cur = null;
    const flush = () => {
      if (!cur) return;
      const byRoute = {}, order = [];
      cur.items.forEach((it) => {
        const rk = normRouteKey(it.s.route) || "__core__";
        if (!byRoute[rk]) { byRoute[rk] = []; order.push(rk); }
        byRoute[rk].push(it);
      });
      if (order.length < 2) {
        cur.items.forEach((it) => slots.push({ kind: "single", entry: it }));
      } else {
        const prio = (rk) => {
          if (baseRoute && rk === baseRoute) return -1;
          if (rk === "__core__") return 0;
          if (rk === "sunny") return 1;
          if (rk === "plan_a") return 2;
          return 10;
        };
        order.sort((a, b) => { const pa = prio(a), pb = prio(b); return pa !== pb ? pa - pb : 0; });
        slots.push({ kind: "deck", groups: order.map((rk) => ({ routeKey: rk, items: byRoute[rk] })) });
      }
      cur = null;
    };
    entries.forEach((e) => {
      const w = segShareTimeWin(e.s);
      if (w.isSpan) { flush(); slots.push({ kind: "single", entry: e }); return; }
      if (!cur) cur = { sMin: w.sMin, eMin: w.eMin, items: [e] };
      else if (w.sMin < cur.eMin) { cur.eMin = Math.max(cur.eMin, w.eMin); cur.items.push(e); }
      else { flush(); cur = { sMin: w.sMin, eMin: w.eMin, items: [e] }; }
    });
    flush();
    return slots;
  };
  const deckSvgIcon = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/></svg>';

  const timelineBody = dayGroups.map((grp, gi) => {
    let dayTitle = "";
    let dayDateIso = "";
    let dayNum = gi + 1;
    if (grp.key === "tbd") {
      dayTitle = "📌 未定行程口袋（尚未決定日期時間）";
      dayNum = 0;
    } else if (undecided) {
      dayNum = parseInt(grp.key.replace(/^D/, ""), 10) || (gi + 1);
      dayTitle = "Day " + dayNum + " · 第 " + dayNum + " 天";
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(grp.key)) {
      dayDateIso = grp.key;
      dayNum = (t.start && /^\d{4}-\d{2}-\d{2}$/.test(t.start))
        ? Math.max(1, Math.round((new Date(grp.key + "T12:00:00Z") - new Date(t.start.slice(0, 10) + "T12:00:00Z")) / 86400000) + 1)
        : (gi + 1);
      dayTitle = "Day " + dayNum + " · " + fmtDateShort(grp.key) + " (" + fmtWeekday(grp.key) + ")";
    } else {
      dayTitle = "未排定時間";
      dayNum = 0;
    }
    const grpRoutes = collectTripRoutes(grp.items.map((e) => e.s));
    const dayOverride = shareDayRoutes[grp.key] || (dayNum ? shareDayRoutes["D" + dayNum] : "") || "";
    const effR = dayOverride || baseRoute || "all";
    let dayRouteHtml = "";
    if (grp.key !== "tbd" && (grpRoutes.length > 0 || dayOverride)) {
      const dOpts = grpRoutes.slice();
      if (baseRoute && !dOpts.includes(baseRoute)) dOpts.unshift(baseRoute);
      dayRouteHtml = '<div class="day-routes">'
        + '<button type="button" class="day-r-pill' + (effR === "all" ? " active" : "") + '" data-share-dr="' + hesc(grp.key) + '|all">全部</button>'
        + dOpts.map((rk) => '<button type="button" class="day-r-pill ' + routeCls(rk) + (effR === rk ? " active" : "") + '" data-share-dr="' + hesc(grp.key) + '|' + hesc(rk) + '">' + hesc(shareRouteLabel(rk) || rk) + '</button>').join("")
        + '</div>';
    }
    let slotCounter = 0;
    const slotsHtml = groupShareSlots(grp.items).map((slot) => {
      const sideCls = (slotCounter++) % 2 === 0 ? "side-r" : "side-l";
      if (slot.kind === "single") {
        const ci = renderItem(slot.entry);
        return '<div class="tl-item ' + sideCls + '" data-idx="' + ci.idx + '" data-start="' + ci.startAttr + '" data-end="' + ci.endAttr + '" data-segroute="' + hesc(ci.segRoute) + '" style="--nc:' + ci.col + '">'
          + '<div class="tl-opp">'
          + (ci.when ? '<div class="opp-when">' + hesc(ci.when) + '</div>' : '')
          + ci.dualWhenSlot
          + '<div class="opp-meta">' + ci.wxSlot + '<span class="rt-pill" data-rt-pill></span></div>'
          + '</div>'
          + '<div class="tl-axis"><span class="tl-line-top"></span><span class="tl-dot" title="' + hesc(ci.typeLabel) + '">' + ci.ico + '</span><span class="tl-line-bot"></span></div>'
          + ci.cardInnerHtml(false)
          + '</div>';
      }
      const dGroups = slot.groups;
      const renderedGroups = dGroups.map((dg) => ({ routeKey: dg.routeKey, cards: dg.items.map(renderItem) }));
      const firstG = renderedGroups[0], firstC = firstG.cards[0], lastC = firstG.cards[firstG.cards.length - 1];
      const deckId = "sdeck_" + hesc(grp.key).replace(/[^a-zA-Z0-9_-]/g, "_") + "_" + slotCounter;
      const tabsHtml = renderedGroups.map((rg, rgi) => {
        const rk = rg.routeKey === "__core__" ? "" : rg.routeKey;
        const rLbl = rk ? (shareRouteLabel(rk) || rk) : "主案行程";
        const rCls = rk ? (" " + routeCls(rk)) : "";
        const gStart = rg.cards[0].s.start || "";
        const gEnd = rg.cards[rg.cards.length - 1].s.end || gStart;
        const gWhen = rg.cards.length > 1 ? ((rg.cards[0].when || "") + " (" + rg.cards.length + ")") : (rg.cards[0].when || "");
        return '<button type="button" class="sdeck-tab' + rCls + (rgi === 0 ? ' active' : '') + '" data-sdecktab="' + deckId + '|' + rgi + '" data-deckwhen="' + hesc(gWhen) + '" data-deckstart="' + hesc(gStart) + '" data-deckend="' + hesc(gEnd) + '">'
          + hesc(rLbl) + ' (' + rg.cards.length + ')'
          + '</button>';
      }).join("");
      const panesHtml = renderedGroups.map((rg, rgi) => {
        return '<div class="sdeck-pane' + (rgi === 0 ? ' active' : '') + '" data-sdeckpane="' + deckId + '|' + rgi + '">'
          + rg.cards.map((c) => c.cardInnerHtml(true)).join("")
          + '</div>';
      }).join("");
      return '<div class="tl-item is-deck ' + sideCls + '" data-start="' + hesc(firstC.s.start || "") + '" data-end="' + hesc(lastC.s.end || firstC.s.start || "") + '" data-segroute="" style="--nc:' + firstC.col + '">'
        + '<div class="tl-opp">'
        + '<div class="opp-when" data-deckopp="' + deckId + '">' + hesc(firstC.when || "") + '</div>'
        + firstC.dualWhenSlot
        + '<div class="opp-meta">' + firstC.wxSlot + '<span class="rt-pill" data-rt-pill></span></div>'
        + '</div>'
        + '<div class="tl-axis"><span class="tl-line-top"></span><span class="tl-dot" title="同時間備案">' + deckSvgIcon + '</span><span class="tl-line-bot"></span></div>'
        + '<div class="tl-deck-wrap" id="' + deckId + '">'
          + '<div class="tl-deck-stage">'
            + '<div class="tl-deck-bar">'
              + '<div class="sdeck-tabs">' + tabsHtml + '</div>'
              + '<span class="sdeck-hint">⇄ 同時間備案疊卡</span>'
            + '</div>'
            + panesHtml
          + '</div>'
        + '</div>'
        + '</div>';
    }).join("");
    return '<section class="tl-day-sec" data-day="' + hesc(grp.key) + '">'
      + '<div class="tl-milestone">'
      + '<div class="ms-pill"><span class="ms-ttl">' + hesc(dayTitle) + '</span>'
      + (dayDateIso ? '<span class="ms-wx" data-daywx="' + hesc(dayDateIso) + '"></span>' : '')
      + '<span class="day-cost-pill" data-daycost="' + hesc(grp.key) + '"></span>'
      + '</div>'
      + dayRouteHtml
      + '</div>'
      + slotsHtml
      + '</section>';
  }).join("");

  const dayTabsHtml = dayGroups.length > 1
    ? ('<div class="day-tabs" id="dayTabs"><button type="button" class="day-tab active" data-dayfilter="all">全部 (' + segs.length + ')</button>'
      + dayGroups.map((grp, gi) => {
          const lbl = grp.key === "tbd"
            ? ("📌 未定 (" + grp.items.length + ")")
            : (undecided ? ("Day " + grp.key.replace(/^D/, "")) : (/^\d{4}-\d{2}-\d{2}$/.test(grp.key) ? ("D" + (gi + 1) + " · " + fmtDateShort(grp.key)) : "其他"));
          const dWx = /^\d{4}-\d{2}-\d{2}$/.test(grp.key) ? (' <span class="tab-wx" data-tabwx="' + hesc(grp.key) + '"></span>') : '';
          return '<button type="button" class="day-tab" data-dayfilter="' + hesc(grp.key) + '">' + hesc(lbl) + dWx + '</button>';
        }).join("")
      + '</div>')
    : "";

  const routeBarHtml = tripRoutes.length
    ? ('<div class="route-bar" id="routeBar">'
      + (initDrCount
          ? ('<button type="button" class="route-pill' + (initRoute === "__perday__" ? " active" : "") + '" data-routefilter="__perday__">🗓️ 各天分流 (' + initDrCount + ')</button>')
          : '')
      + '<button type="button" class="route-pill' + ((initRoute === "all" || initRoute === "__all_raw__") ? " active" : "") + '" data-routefilter="' + (initDrCount ? "__all_raw__" : "all") + '">全部展開</button>'
      + tripRoutes.map((rk) => '<button type="button" class="route-pill ' + routeCls(rk) + (initRoute === rk ? " active" : "") + '" data-routefilter="' + hesc(rk) + '">' + hesc(shareRouteLabel(rk) || rk) + '</button>').join("")
      + '</div>')
    : "";

  const matchedSids = new Set(segs.map((s) => s.sid));
  const tripLogs = (Array.isArray(t.logs) ? t.logs : []).filter((lg) => lg && lg.shareable !== false && (!lg.sid || !matchedSids.has(lg.sid)));
  const renderAttMediaInline = (arr) => {
    const clean = (Array.isArray(arr) ? arr : []).filter((a) => a && (hideSens ? (a.kind !== "ticket" && a.kind !== "pass") : ((a.kind !== "ticket" && a.kind !== "pass") || a.shareable === true || a.kind === "pass")) && t.shareToken);
    if (!clean.length) return "";
    return clean.map((a) => {
      const href = '/t/' + encodeURIComponent(t.shareToken) + '/files/' + encodeURIComponent(a.id);
      const mm = String(a.mime || "").toLowerCase();
      if (mm.startsWith("video/") || a.kind === "video") return '<div class="media-wrap"><div class="media-lbl">🎬 ' + hesc(a.name) + '</div><video class="media-player" controls playsinline preload="metadata" src="' + href + '"></video></div>';
      if (mm.startsWith("audio/") || a.kind === "audio") return '<div class="media-wrap"><div class="media-lbl">🎙️ ' + hesc(a.name) + '</div><audio class="media-audio" controls preload="metadata" src="' + href + '"></audio></div>';
      const ico = (a.kind === "ticket" || a.kind === "pass") ? "🎫 " : "📎 ";
      return '<a class="att-pill' + ((a.kind === "ticket" || a.kind === "pass") ? ' tkt' : '') + '" href="' + href + '" target="_blank" rel="noopener">' + ico + hesc(a.name) + '</a>';
    }).join("");
  };
  const tripLogsHtml = tripLogs.length
    ? ('<div class="sec-box"><h3>📝 隨行紀錄與避坑提醒</h3>' + tripLogs.map((lg) => {
        const tagMap = { avoid: "⚠️ 避坑提醒", tip: "💡 隨行心得", highlight: "⭐ 推薦亮點" };
        return '<div class="log-box ' + hesc(lg.tag || "tip") + '" style="margin-top:8px">'
          + '<div class="log-tag">' + (tagMap[lg.tag] || "💡 隨行紀錄") + '</div>'
          + (lg.text ? '<div class="log-txt">' + hesc(lg.text) + '</div>' : '')
          + renderAttMediaInline(lg.media)
          + '</div>';
      }).join("") + '</div>')
    : "";

  const tripLinksHtml = (Array.isArray(t.links) && t.links.length)
    ? ('<div class="sec-box"><h3>🔗 參考連結</h3>' + t.links.map((l) =>
        '<a class="lnk-item" href="' + hesc(l.url) + '" target="_blank" rel="noopener"><b>' + hesc(l.title || l.url) + '</b>'
        + (l.recommendedBy ? ' <span class="tag">' + hesc(l.recommendedBy) + '</span>' : '')
        + (l.summary ? '<div class="lnk-sum">' + hesc(l.summary) + '</div>' : '')
        + '</a>').join("") + '</div>')
    : "";
  const tripAtts = (Array.isArray(t.attachments) ? t.attachments : []).filter((a) => a && (hideSens ? (a.kind !== "ticket" && a.kind !== "pass") : ((a.kind !== "ticket" && a.kind !== "pass") || a.shareable === true || a.kind === "pass")) && t.shareToken);
  const tripAttsHtml = tripAtts.length
    ? ('<div class="sec-box"><h3>📂 旅程附件與票券</h3><div class="att-row">' + renderAttMediaInline(tripAtts) + '</div></div>')
    : "";
  const totalDays = tripDayCount(t);
  const dateLabel = undecided
    ? ("時間未定 · " + totalDays + " 天" + (t.versionTag ? " (" + hesc(t.versionTag) + ")" : ""))
    : (fmtDateShort(t.start) + " – " + fmtDateShort(t.end) + " (" + totalDays + " 天)");
  const heroTz = t.timezone || "Asia/Taipei";
  let heroTodayIso = "";
  try { heroTodayIso = new Intl.DateTimeFormat("en-CA", { timeZone: heroTz }).format(new Date()); }
  catch (e) { heroTodayIso = new Date().toISOString().slice(0, 10); }
  const heroToTxt = t.to || "目的地";
  const heroPlaneSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M2 11.5 21.5 3l-8.2 18.5-2.2-7.6-9.1-2.4Z" fill="currentColor"/></svg>';
  const sStartDiff = (!undecided && isDate(t.start) && heroTodayIso) ? Math.round((new Date(t.start + "T00:00:00Z") - new Date(heroTodayIso + "T00:00:00Z")) / 86400000) : null;
  const sEndDiff = (!undecided && isDate(t.end) && heroTodayIso) ? Math.round((new Date(t.end + "T00:00:00Z") - new Date(heroTodayIso + "T00:00:00Z")) / 86400000) : null;
  let heroLeadHtml = "";
  if (undecided) {
    heroLeadHtml = '<div class="hero-lead"><span class="hero-num">' + totalDays + '</span><span class="hero-kicker">天草案 · ' + hesc(heroToTxt) + '</span></div>';
  } else if (sStartDiff !== null && sStartDiff > 0) {
    heroLeadHtml = '<div class="hero-lead"><span class="hero-num">' + sStartDiff + '</span><span class="hero-kicker">天後啟程前往 ' + hesc(heroToTxt) + '</span></div>';
  } else if (sStartDiff !== null && sStartDiff <= 0 && (sEndDiff === null || sEndDiff >= 0)) {
    const curD = Math.abs(sStartDiff) + 1;
    heroLeadHtml = '<div class="hero-lead"><span class="hero-num">D' + curD + '</span><span class="hero-kicker">旅途第 ' + curD + ' 天 · ' + hesc(heroToTxt) + '</span></div>';
  } else {
    heroLeadHtml = '<div class="hero-lead"><span class="hero-num">' + totalDays + '</span><span class="hero-kicker">天旅程回憶 · ' + hesc(heroToTxt) + '</span></div>';
  }
  const heroRouteVizHtml = (t.from || t.to)
    ? ('<div class="hero-route-viz">'
      + (t.from ? '<span>' + hesc(t.from) + '</span><span class="hero-rv-line"></span>' : '')
      + '<span class="hero-rv-plane">' + heroPlaneSvg + '</span>'
      + '<span class="hero-rv-line"></span><span>' + hesc(heroToTxt) + '</span></div>')
    : "";
  const safeCustomPhoto = (t.photo && /^https?:\/\//i.test(String(t.photo).trim())) ? String(t.photo).trim() : "";
  const heroBgHtml = '<div class="hero-bg">'
    + '<img id="shareHeroImg" src="' + hesc(safeCustomPhoto || "https://images.unsplash.com/photo-1488646953014-85cb44e25828?w=1000&q=80") + '"'
    + (safeCustomPhoto ? '' : (' data-city="' + hesc(t.to || "") + '"'))
    + ' alt="' + hesc(heroToTxt) + '" referrerpolicy="no-referrer" onerror="this.style.opacity=\'0\'">'
    + '</div>';
  const clientPayload = JSON.stringify({
    to: t.to || "",
    from: t.from || "",
    start: t.start || "",
    end: t.end || "",
    undecided: undecided,
    timezone: t.timezone || "",
    homeTimezone: t.homeTimezone || "Asia/Taipei",
    currency: t.currency || "",
    travelers: normTripTravelers(t.travelers ?? t.pax),
    budget: hideSens ? null : normTripBudget(t.budget),
    hideSens: hideSens,
    gpxCoord: gpxCoord,
    routes: tripRoutes,
    baseActiveRoute: baseRoute,
    dayRoutes: shareDayRoutes,
    activeRoute: initRoute
  }).replace(/</g, "\\u003c");

  let canonOrigin = "https://travel.david888.com";
  let canonUrl = t.shareToken ? (canonOrigin + "/t/" + encodeURIComponent(t.shareToken)) : canonOrigin;
  if (sharePageUrl) {
    try {
      const pu = new URL(sharePageUrl);
      canonOrigin = pu.origin;
      canonUrl = pu.toString();
    } catch (e) {}
  }
  const tripTitleRaw = String(t.label || t.to || "旅程分享").trim();
  const pageTitle = tripTitleRaw + " · 888travel";
  const routeText = (t.from ? (t.from + " → ") : "") + (t.to || "");
  const dateText = undecided
    ? ("時間未定 · " + totalDays + " 天")
    : (t.start && t.end ? (t.start + " – " + t.end + "（" + totalDays + " 天）") : (totalDays + " 天行程"));
  const spotNames = segs.slice(0, 3).map((s) => String(s && s.name || "").trim()).filter(Boolean);
  const rawDesc = [
    routeText ? ("路線 " + routeText) : "",
    dateText,
    segs.length ? ("共 " + segs.length + " 項行程" + (spotNames.length ? "：" + spotNames.join("、") : "")) : "",
    "888漫步旅遊唯讀即時時間軸，支援天氣偵測、雙時區與 Google 地圖導航。"
  ].filter(Boolean).join("｜");
  const shareDesc = rawDesc.length > 158 ? (rawDesc.slice(0, 157).trim() + "…") : rawDesc;
  const ogImgUrl = canonOrigin + "/og-888travel.png?v=" + encodeURIComponent(API_VERSION);
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "WebPage",
    "name": pageTitle,
    "description": shareDesc,
    "url": canonUrl,
    "inLanguage": "zh-Hant-TW",
    "isPartOf": {
      "@type": "WebSite",
      "name": "888漫步旅遊 · 888travel",
      "url": canonOrigin
    }
  }).replace(/</g, "\\u003c");

  return '<!doctype html><html lang="zh-Hant-TW"><head>'
    + '<meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
    + '<title>' + hesc(pageTitle) + '</title>'
    + '<meta name="description" content="' + hesc(shareDesc) + '">'
    + '<meta name="robots" content="noindex, nofollow">'
    + '<meta name="theme-color" content="#ECE7DC">'
    + '<link rel="canonical" href="' + hesc(canonUrl) + '">'
    + '<link rel="manifest" href="/manifest.webmanifest">'
    + '<link rel="icon" type="image/svg+xml" href="/favicon.svg">'
    + '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">'
    + '<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png">'
    + '<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">'
    + '<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png">'
    + '<meta property="og:type" content="website">'
    + '<meta property="og:site_name" content="888漫步旅遊 · 888travel">'
    + '<meta property="og:locale" content="zh_TW">'
    + '<meta property="og:locale:alternate" content="en_US">'
    + '<meta property="og:url" content="' + hesc(canonUrl) + '">'
    + '<meta property="og:title" content="' + hesc(pageTitle) + '">'
    + '<meta property="og:description" content="' + hesc(shareDesc) + '">'
    + '<meta property="og:image" content="' + hesc(ogImgUrl) + '">'
    + '<meta property="og:image:secure_url" content="' + hesc(ogImgUrl) + '">'
    + '<meta property="og:image:type" content="image/png">'
    + '<meta property="og:image:width" content="1200">'
    + '<meta property="og:image:height" content="630">'
    + '<meta property="og:image:alt" content="' + hesc(tripTitleRaw) + '">'
    + '<meta name="twitter:card" content="summary_large_image">'
    + '<meta name="twitter:site" content="@888travel">'
    + '<meta name="twitter:title" content="' + hesc(pageTitle) + '">'
    + '<meta name="twitter:description" content="' + hesc(shareDesc) + '">'
    + '<meta name="twitter:image" content="' + hesc(ogImgUrl) + '">'
    + '<meta name="twitter:image:alt" content="' + hesc(tripTitleRaw) + '">'
    + '<script type="application/ld+json">' + jsonLd + '</script>'
    + '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
    + '<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;700&family=Noto+Sans+TC:wght@400;500;700&display=swap" rel="stylesheet">'
    + "<style>"
    + ":root{--bg:#ECE7DC;--card:#FFFFFF;--soft:#F7F4EC;--ink:#16130C;--muted:#5E5648;--line:rgba(22,19,12,.12);--coral:#FF5A35;--teal:#0D9488;--green:#1B8A57;--amber:#D97706;--mono:'JetBrains Mono',ui-monospace,monospace;--body:'Noto Sans TC',-apple-system,BlinkMacSystemFont,'PingFang TC','Microsoft JhengHei',sans-serif}"
    + "*{box-sizing:border-box}body{font-family:var(--body);background:var(--bg);color:var(--ink);margin:0;padding:24px 16px 48px;font-size:16px;line-height:1.6}"
    + "main{max-width:960px;margin:0 auto}"
    + ".hero{position:relative;overflow:hidden;background:var(--ink);color:#F4EFE4;border-radius:26px;padding:26px 28px;box-shadow:0 24px 48px -28px rgba(22,19,12,.55)}"
    + ".hero-bg{position:absolute;top:0;right:0;bottom:0;width:54%;pointer-events:none;z-index:0;overflow:hidden}"
    + ".hero-bg img{width:100%;height:100%;object-fit:cover;object-position:center;display:block;opacity:.88;filter:saturate(.92) contrast(1.04);transition:opacity .35s ease}"
    + ".hero-bg::after{content:\"\";position:absolute;inset:0;background:linear-gradient(90deg,var(--ink) 0%,rgba(22,19,12,.72) 26%,rgba(22,19,12,.18) 68%,rgba(22,19,12,.06) 100%),linear-gradient(180deg,rgba(22,19,12,.08) 0%,rgba(22,19,12,.68) 72%,var(--ink) 100%)}"
    + ".hero-fg{position:relative;z-index:2}"
    + ".hero-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}"
    + ".route-chip{font-family:var(--mono);font-size:14px;font-weight:700;color:#F4EFE4;background:rgba(22,19,12,.55);border:1px solid rgba(244,239,228,.22);padding:4px 12px;border-radius:999px;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}"
    + ".rt-phase{font-size:14px;font-weight:700;padding:4px 12px;border-radius:999px;background:rgba(255,90,53,.28);color:#FFD0C4;border:1px solid rgba(255,90,53,.45);display:inline-flex;align-items:center;gap:6px;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}"
    + ".rt-phase.live{background:rgba(27,138,87,.35);color:#A7F3D0;border-color:rgba(134,239,172,.5)}"
    + ".rt-phase.done{background:rgba(22,19,12,.55);color:rgba(244,239,228,.8);border-color:rgba(244,239,228,.24)}"
    + ".hero-main{max-width:660px;margin-bottom:18px}"
    + ".hero-lead{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin:0 0 10px}"
    + ".hero-num{font-family:var(--body);font-weight:800;font-size:clamp(38px,5.6vw,56px);line-height:.92;letter-spacing:-.03em;color:#FFF;font-variant-numeric:tabular-nums;text-shadow:0 2px 16px rgba(22,19,12,.6)}"
    + ".hero-kicker{font-weight:700;font-size:clamp(18px,2.4vw,24px);line-height:1.25;color:rgba(244,239,228,.92);text-shadow:0 2px 12px rgba(22,19,12,.6)}"
    + ".hero-route-viz{display:flex;align-items:center;gap:10px;flex-wrap:nowrap;margin:0 0 10px;font-weight:800;font-size:clamp(16px,2.3vw,22px);color:#FFF}"
    + ".hero-route-viz>span:first-child,.hero-route-viz>span:last-child{min-width:0;overflow-wrap:anywhere}"
    + ".hero-rv-line{flex:1 1 16px;min-width:14px;max-width:110px;height:0;border-top:2px dashed rgba(244,239,228,.34)}"
    + ".hero-rv-plane{color:var(--coral);display:inline-flex;align-items:center;flex:none}"
    + "h1{font-size:clamp(22px,3.2vw,30px);line-height:1.28;margin:0 0 4px;font-weight:700;color:#FFF;overflow-wrap:anywhere;text-shadow:0 2px 12px rgba(22,19,12,.5)}"
    + ".hero-sub{color:rgba(244,239,228,.8);font-size:15px;margin:0}"
    + ".telemetry{display:grid;grid-template-columns:1fr 1fr;gap:12px}"
    + ".tele-card{background:rgba(22,19,12,.58);border:1px solid rgba(244,239,228,.16);border-radius:16px;padding:12px 15px;display:flex;flex-direction:column;gap:4px;-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}"
    + ".tele-k{font-size:14px;color:rgba(244,239,228,.68);display:flex;align-items:center;justify-content:space-between;gap:8px}"
    + ".tele-v{font-size:16px;font-weight:700;color:#FFF;font-variant-numeric:tabular-nums}"
    + ".tele-sub{font-size:14px;color:rgba(244,239,228,.82);display:flex;flex-wrap:wrap;gap:6px 10px;margin-top:2px}"
    + ".fx-card{margin-top:12px;background:rgba(22,19,12,.58);border:1px solid rgba(244,239,228,.16);border-radius:16px;padding:10px 15px;display:none;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}"
    + ".fx-card.show{display:flex}"
    + ".fx-conv{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}"
    + ".fx-inp{width:96px;padding:5px 9px;border-radius:8px;border:1px solid rgba(244,239,228,.25);background:rgba(0,0,0,.25);color:#fff;font-family:var(--mono);font-size:14px;text-align:right}"
    + ".wx-warn{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;background:rgba(232,154,43,.22);color:#FCD34D;border:1px solid rgba(252,211,77,.35);padding:3px 10px;border-radius:10px;font-size:14px;font-weight:600;margin-top:4px}"
    + ".wx-rain-btn{border:1px solid rgba(56,189,248,.6);background:#0284C7;color:#fff;font-family:var(--body);font-size:14px;font-weight:700;padding:3px 10px;border-radius:999px;cursor:pointer}"
    + ".route-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:16px 0 0}"
    + ".route-pill{border:1px solid var(--line);background:var(--card);color:var(--muted);font-family:var(--body);font-size:14px;font-weight:700;padding:7px 14px;border-radius:999px;cursor:pointer;transition:all .15s ease}"
    + ".route-pill.active{background:var(--ink);color:#fff;border-color:var(--ink)}"
    + ".route-pill.sunny.active{background:#D97706;color:#fff;border-color:#D97706}"
    + ".route-pill.rain.active{background:#0284C7;color:#fff;border-color:#0284C7}"
    + ".r-badge{font-size:14px;font-weight:700;padding:3px 9px;border-radius:999px;background:rgba(22,19,12,.07);color:var(--ink)}"
    + ".r-badge.sunny{background:rgba(217,119,6,.14);color:#92400E}"
    + ".r-badge.rain{background:rgba(2,132,199,.14);color:#0369A1}"
    + ".r-badge.tbd{background:rgba(124,58,237,.12);color:#6D28D9}"
    + ".tl-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:18px 0 14px}"
    + ".day-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}"
    + ".day-tab{border:1px solid var(--line);background:var(--card);color:var(--muted);font-family:var(--body);font-size:14px;font-weight:600;padding:7px 14px;border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:all .15s ease}"
    + ".day-tab.active{background:var(--ink);color:#fff;border-color:var(--ink)}"
    + ".mode-seg{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:999px;background:rgba(22,19,12,.06);border:1px solid var(--line)}"
    + ".mode-seg button{border:none;background:transparent;color:var(--muted);font-family:var(--body);font-size:14px;font-weight:600;padding:5px 12px;border-radius:999px;cursor:pointer}"
    + ".mode-seg button.active{background:var(--card);color:var(--ink);box-shadow:0 1px 4px rgba(22,19,12,.12)}"
    + ".tl-wrap{position:relative;padding:6px 0 12px}"
    + ".tl-now-banner{display:none;align-items:center;justify-content:center;gap:8px;margin:0 auto 14px;padding:8px 16px;border-radius:999px;background:#FFF7ED;border:1px solid rgba(255,90,53,.35);color:#9A3412;font-size:14px;font-weight:700;width:fit-content;max-width:100%}"
    + ".tl-now-banner.show{display:flex}"
    + ".pulse-dot{width:9px;height:9px;border-radius:50%;background:var(--coral);display:inline-block;animation:pulseRing 1.8s infinite}"
    + "@keyframes pulseRing{0%{box-shadow:0 0 0 0 rgba(255,90,53,.55)}70%{box-shadow:0 0 0 8px rgba(255,90,53,0)}100%{box-shadow:0 0 0 0 rgba(255,90,53,0)}}"
    + ".tl-milestone{display:flex;justify-content:center;align-items:center;gap:8px;flex-wrap:wrap;margin:18px 0 14px;position:relative;z-index:2}"
    + ".day-routes{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}"
    + ".day-r-pill{border:1px solid var(--line);background:var(--card);color:var(--muted);font-family:var(--body);font-size:14px;font-weight:600;padding:5px 11px;border-radius:999px;cursor:pointer;transition:all .15s ease}"
    + ".day-r-pill.active{background:var(--ink);color:#fff;border-color:var(--ink)}"
    + ".day-r-pill.sunny.active{background:#D97706;color:#fff;border-color:#D97706}"
    + ".day-r-pill.rain.active{background:#0284C7;color:#fff;border-color:#0284C7}"
    + ".ms-pill{display:inline-flex;align-items:center;flex-wrap:wrap;justify-content:center;gap:8px 12px;background:var(--ink);color:#F4EFE4;padding:8px 18px;border-radius:999px;font-size:14.5px;font-weight:700;box-shadow:0 6px 16px rgba(22,19,12,.16)}"
    + ".ms-wx{font-weight:500;font-size:14px;color:#FDE68A}"
    + ".tl-item{display:grid;grid-template-columns:1fr 52px 1fr;align-items:stretch;position:relative}"
    + ".tl-axis{grid-column:2;grid-row:1;display:flex;flex-direction:column;align-items:center;position:relative}"
    + ".tl-line-top,.tl-line-bot{width:2px;flex:1;background:rgba(22,19,12,.18);min-height:14px}"
    + ".tl-item:first-of-type .tl-line-top{background:transparent}"
    + ".tl-item:last-of-type .tl-line-bot{background:transparent}"
    + ".tl-dot{width:38px;height:38px;border-radius:50%;background:var(--card);border:2.5px solid var(--nc);color:var(--nc);display:flex;align-items:center;justify-content:center;flex:none;box-shadow:0 2px 8px rgba(22,19,12,.08);z-index:2;transition:all .2s ease}"
    + ".tl-item.is-done .tl-dot{background:#E7F5EE;border-color:var(--green);color:var(--green)}"
    + ".tl-item.is-done .tl-line-top,.tl-item.is-done .tl-line-bot{background:var(--green)}"
    + ".tl-item.is-done .tl-card{opacity:.82}"
    + ".tl-item.is-live .tl-dot{background:var(--coral);border-color:var(--coral);color:#fff;animation:pulseRing 1.8s infinite}"
    + ".tl-item.is-live .tl-card{border-color:var(--coral);box-shadow:0 10px 28px -12px rgba(255,90,53,.35)}"
    + ".tl-item.is-next .tl-dot{background:var(--nc);color:#fff}"
    + ".tl-item.is-next .tl-card{border-color:rgba(22,19,12,.28)}"
    + ".tl-opp{grid-row:1;padding:12px 14px 20px;display:flex;flex-direction:column;justify-content:flex-start;gap:5px}"
    + ".tl-card{grid-row:1;background:var(--card);border:1.5px solid var(--line);border-radius:18px;padding:16px 18px;margin-bottom:16px;min-width:0;box-shadow:0 4px 14px -8px rgba(22,19,12,.14)}"
    + ".tl-item.side-r .tl-opp{grid-column:1;align-items:flex-end;text-align:right}"
    + ".tl-item.side-r .tl-card{grid-column:3}"
    + ".tl-item.side-l .tl-opp{grid-column:3;align-items:flex-start;text-align:left}"
    + ".tl-item.side-l .tl-card{grid-column:1}"
    + ".opp-when{font-family:var(--mono);font-size:14.5px;font-weight:700;color:var(--ink)}"
    + ".opp-dual{font-size:14px;color:var(--muted)}"
    + ".opp-dual:empty{display:none}"
    + ".opp-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}"
    + ".tl-item.side-r .opp-meta{justify-content:flex-end}"
    + ".wx-slot:empty,.rt-pill:empty,.mob-rt:empty,.mob-wx:empty,.tab-wx:empty,.ms-wx:empty{display:none}"
    + ".wx-chip{display:inline-flex;align-items:center;gap:4px;font-size:14px;font-weight:600;padding:3px 10px;border-radius:999px;background:rgba(13,148,136,.1);color:#0F5132;border:1px solid rgba(13,148,136,.22)}"
    + ".wx-chip.rain{background:rgba(217,119,6,.12);color:#92400E;border-color:rgba(217,119,6,.3)}"
    + ".rt-pill{display:inline-flex;align-items:center;gap:4px;font-size:14px;font-weight:700;padding:3px 10px;border-radius:999px}"
    + ".rt-pill.done{background:rgba(27,138,87,.12);color:var(--green)}"
    + ".rt-pill.live{background:rgba(255,90,53,.14);color:var(--coral)}"
    + ".rt-pill.next{background:rgba(30,64,255,.1);color:#1E40FF}"
    + ".rt-pill.up{background:rgba(22,19,12,.06);color:var(--muted)}"
    + ".card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px}"
    + ".t-badge{font-size:14px;font-weight:700;padding:3px 10px;border-radius:999px}"
    + ".cash-pill{display:inline-flex;align-items:center;gap:4px;font-size:14px;font-weight:700;padding:3px 10px;border-radius:999px;background:rgba(217,119,6,.15);color:#92400E;border:1px solid rgba(217,119,6,.36)}"
    + ".day-cost-pill{font-family:var(--mono);font-size:14px;font-weight:700;color:#FCD34D;display:inline-flex;align-items:center;gap:5px}"
    + ".day-cost-pill:empty{display:none}"
    + ".route-chip.cash{background:rgba(217,119,6,.3);border-color:rgba(252,211,77,.45);color:#FDE68A}"
    + ".mob-when,.mob-wx,.mob-rt{display:none}"
    + ".rt-prog{display:none;height:5px;border-radius:999px;background:rgba(255,90,53,.15);overflow:hidden;margin:6px 0 8px}"
    + ".rt-prog.show{display:block}.rt-prog>i{display:block;height:100%;background:var(--coral);border-radius:999px}"
    + ".ttl{font-weight:700;font-size:17.5px;line-height:1.35;color:var(--ink);margin-bottom:4px;overflow-wrap:anywhere}"
    + ".n{font-size:15px;color:var(--ink);margin-top:4px;overflow-wrap:anywhere}"
    + ".a{font-size:14.5px;color:var(--muted);margin-top:6px;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;overflow-wrap:anywhere}"
    + ".map-link{display:inline-flex;align-items:center;gap:3px;font-size:14px;font-weight:700;color:#1E40FF;text-decoration:none;background:rgba(30,64,255,.08);padding:2px 10px;border-radius:999px}"
    + ".spots-row{display:flex;flex-wrap:wrap;gap:6px 8px;margin-top:7px;align-items:center}"
    + ".fb-box{margin-top:10px;padding:10px 12px;border-radius:12px;background:rgba(217,119,6,.08);border:1px solid rgba(217,119,6,.25);font-size:14px;color:var(--ink)}"
    + ".fb-tag{font-weight:700;color:var(--amber)}.fb-note{color:var(--muted);margin-top:3px}"
    + ".gpx-box,.menu-box{margin-top:10px;padding:10px 12px;background:var(--soft);border:1px solid #e5decd;border-radius:12px}"
    + ".gpx-chips{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:14px;font-weight:600;color:#0f5132;font-family:var(--mono)}"
    + ".gpx-svg{width:100%;height:44px;margin-top:6px;display:block}"
    + ".vid-card{margin-top:10px;position:relative;border-radius:12px;overflow:hidden;border:1px solid var(--line);background:#000;aspect-ratio:16/9}"
    + ".vid-card img{width:100%;height:100%;object-fit:cover;display:block;opacity:.88}"
    + ".vid-card iframe{width:100%;height:100%;border:0;display:block}"
    + ".vid-play{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(22,19,12,.86);color:#fff;border:1px solid rgba(255,255,255,.28);border-radius:999px;padding:9px 18px;font-family:var(--body);font-size:14.5px;font-weight:700;cursor:pointer}"
    + ".media-wrap{margin-top:8px;background:var(--soft);border:1px solid #e5decd;border-radius:12px;padding:8px 10px}"
    + ".media-lbl{font-size:14px;font-weight:600;color:var(--muted);margin-bottom:5px}"
    + ".media-player{width:100%;max-height:260px;border-radius:8px;display:block;background:#000}"
    + ".media-audio{width:100%;height:38px;display:block}"
    + ".log-box{margin-top:10px;padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:#F8FAFC;font-size:14.5px}"
    + ".log-box.avoid{background:#FEF2F2;border-color:rgba(220,38,38,.25)}"
    + ".log-box.highlight{background:#FFFBEB;border-color:rgba(217,119,6,.28)}"
    + ".log-tag{font-size:14px;font-weight:700;margin-bottom:2px}.log-txt{color:var(--ink);overflow-wrap:anywhere}"
    + ".menu-hdr{font-size:14px;font-weight:700;color:#7c2d12;margin-bottom:4px}.menu-row{display:flex;justify-content:space-between;gap:8px;font-size:14px;padding:4px 0;border-top:1px dashed #e5decd}"
    + ".att-row{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.att-pill{display:inline-block;font-size:14px;padding:4px 12px;border-radius:999px;background:#efe9db;color:var(--ink);text-decoration:none;border:1px solid #dcd3bf}"
    + ".att-pill.tkt{background:rgba(30,64,255,.1);border-color:rgba(30,64,255,.25);color:#1E40FF;font-weight:600}"
    + ".sec-box{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:16px 18px;margin-top:14px}.sec-box h3{margin:0 0 8px;font-size:16px}"
    + ".lnk-item{display:block;padding:8px 0;border-top:1px solid #f0eadc;color:var(--ink);text-decoration:none;font-size:15px}.lnk-item:first-of-type{border-top:0}.lnk-sum{font-size:14px;color:var(--muted);margin-top:2px}.tag{font-size:14px;padding:2px 8px;border-radius:6px;background:#f0eadc;color:var(--muted)}"
    + "footer{margin-top:26px;text-align:center;color:#756d5e;font-size:14px}"
    + ".tl-card.is-alt-route{border-style:dashed;border-color:rgba(2,132,199,.45);background:linear-gradient(180deg,#F8FBFF 0%,#FFFFFF 100%)}"
    + ".tl-deck-wrap{grid-row:1;position:relative;z-index:1;margin:0 6px 24px 0;min-width:0}"
    + ".tl-item.side-r .tl-deck-wrap{grid-column:3}"
    + ".tl-item.side-l .tl-deck-wrap{grid-column:1}"
    + ".tl-deck-wrap::before,.tl-deck-wrap::after{content:\"\";position:absolute;inset:0;border-radius:18px;pointer-events:none}"
    + ".tl-deck-wrap::before{transform:translate(5px,6px);background:#EFF6FF;border:1.5px solid rgba(2,132,199,.32);z-index:-1;box-shadow:0 4px 12px -6px rgba(2,132,199,.18)}"
    + ".tl-deck-wrap::after{transform:translate(10px,11px);background:#F8F5EE;border:1px solid rgba(22,19,12,.14);z-index:-2}"
    + ".tl-deck-wrap.is-flat::before,.tl-deck-wrap.is-flat::after{display:none}"
    + ".tl-deck-stage{background:var(--card);border:1.5px solid rgba(2,132,199,.32);border-radius:18px;padding:12px 14px 14px;box-shadow:0 8px 24px -14px rgba(22,19,12,.2);min-width:0}"
    + ".tl-deck-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:10px;margin-bottom:10px;border-bottom:1px dashed var(--line)}"
    + ".sdeck-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}"
    + ".sdeck-tab{border:1px solid var(--line);background:var(--soft);color:var(--muted);font-family:var(--body);font-size:14px;font-weight:700;padding:5px 12px;border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}"
    + ".sdeck-tab.active{background:var(--ink);color:#fff;border-color:var(--ink)}"
    + ".sdeck-tab.rain.active{background:#0284C7;border-color:#0284C7;color:#fff}"
    + ".sdeck-tab.sunny.active{background:#D97706;border-color:#D97706;color:#fff}"
    + ".sdeck-hint{font-size:14px;color:var(--muted);font-weight:600;white-space:nowrap}"
    + ".sdeck-pane{display:none;flex-direction:column;gap:10px}"
    + ".sdeck-pane.active{display:flex}"
    + ".sdeck-card{background:var(--soft);border:1px solid var(--line);border-radius:14px;padding:13px 15px;min-width:0}"
    + ".sdeck-card.is-rain-card{background:#F4F9FF;border-color:rgba(2,132,199,.25)}"
    + ".deck-when-inline{font-family:var(--mono);font-size:14px;font-weight:700;color:var(--ink)}"
    + "body.tl-vert .tl-milestone{justify-content:flex-start}"
    + "body.tl-vert .tl-item{grid-template-columns:42px 1fr}"
    + "body.tl-vert .tl-axis{grid-column:1}"
    + "body.tl-vert .tl-opp{display:none}"
    + "body.tl-vert .tl-item .tl-card,body.tl-vert .tl-item .tl-deck-wrap{grid-column:2!important}"
    + "body.tl-vert .mob-when,body.tl-vert .mob-rt{display:inline-flex}"
    + "body.tl-vert .mob-wx{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}"
    + "body.tl-vert .mob-when{font-family:var(--mono);font-size:14px;font-weight:700;color:var(--muted)}"
    + "@media(max-width:759px){"
    + ".hero{padding:20px 18px;border-radius:22px}"
    + ".hero-bg{width:100%;height:220px;bottom:auto;opacity:.62}"
    + ".hero-bg::after{background:linear-gradient(90deg,rgba(22,19,12,.92) 0%,rgba(22,19,12,.52) 55%,rgba(22,19,12,.18) 100%),linear-gradient(180deg,rgba(22,19,12,.15) 0%,rgba(22,19,12,.72) 72%,var(--ink) 100%)}"
    + ".telemetry{grid-template-columns:1fr}.mode-seg{display:none}"
    + ".tl-milestone{justify-content:flex-start}"
    + ".tl-item{grid-template-columns:40px 1fr}"
    + ".tl-axis{grid-column:1}"
    + ".tl-opp{display:none}"
    + ".tl-item .tl-card{grid-column:2!important;padding:14px 15px}"
    + ".tl-item .tl-deck-wrap{grid-column:2!important;margin-right:4px}"
    + ".tl-deck-wrap::before{transform:translate(3px,5px)}.tl-deck-wrap::after{transform:translate(6px,9px)}"
    + ".tl-deck-stage{padding:11px 12px 13px}.sdeck-hint{display:none}"
    + ".mob-when,.mob-rt{display:inline-flex}.mob-wx{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}.mob-when{font-family:var(--mono);font-size:14px;font-weight:700;color:var(--muted)}"
    + "}"
    + "</style>"
    + "</head><body>"
    + '<main>'
    + '<section class="hero">'
    + heroBgHtml
    + '<div class="hero-fg">'
    + '<div class="hero-top"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span class="route-chip">' + hesc((t.from ? t.from + " → " : "") + heroToTxt) + '</span>'
    + (normTripTravelers(t.travelers ?? t.pax) > 1 ? ('<span class="route-chip">👥 ' + normTripTravelers(t.travelers ?? t.pax) + '人</span>') : '')
    + (!hideSens ? '<span class="route-chip" id="shareCostChip"' + (shareCostSum.hasCosts ? '' : ' style="display:none"') + '>'
        + (shareCostSum.hasCosts
            ? ('💰 ' + hesc(Object.values(shareCostSum.byCurrency).map((c) => c.currency + ' ' + Math.round(c.total).toLocaleString() + (c.perPersonTotal != null ? ' · 每人 ' + Math.round(c.perPersonTotal).toLocaleString() : '')).join(' · ')))
            : '')
        + '</span>' : '')
    + '<span class="route-chip cash" id="shareCashChip"' + (shareCostSum.cashOnlyCount > 0 ? '' : ' style="display:none"') + '>'
      + (shareCostSum.cashOnlyCount > 0
          ? (!hideSens && Object.keys(shareCostSum.cashOnlyByCurrency || {}).length
              ? ('💵 現金 ' + hesc(Object.entries(shareCostSum.cashOnlyByCurrency).map(([cur, amt]) => cur + ' ' + Math.round(amt).toLocaleString()).join(' · ')))
              : ('💵 ' + shareCostSum.cashOnlyCount + '處僅收現金'))
          : '')
      + '</span>'
    + (hideSens ? '<span class="route-chip">🔒 隱私分享</span>' : '')
    + '</div><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><button type="button" id="offlineSaveBtn" style="border:1px solid rgba(244,239,228,.28);background:rgba(22,19,12,.55);color:#F4EFE4;font-family:var(--body);font-size:14px;font-weight:700;padding:4px 12px;border-radius:999px;cursor:pointer;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)">📥 離線打包</button><span class="rt-phase" id="rtPhase">⏳ 計算即時狀態…</span></div></div>'
    + '<div class="hero-main">'
    + heroLeadHtml
    + heroRouteVizHtml
    + '<h1>' + hesc(t.label || t.to || "Trip") + '</h1>'
    + '<p class="hero-sub">' + dateLabel + (t.timezone ? " · " + hesc(t.timezone) : "") + '</p>'
    + (function(){
        const curU = String(t.currency || "").toUpperCase();
        const toL = String(t.to || "").toLowerCase(), tzL = String(t.timezone || "").toLowerCase();
        let tip = "";
        if (curU === "JPY" || /tokyo|osaka|kyoto|okinawa|hokkaido|sapporo|fukuoka|東京|大阪|京都|沖繩|北海道|日本/.test(toL) || tzL === "asia/tokyo") tip = "🇯🇵 日本無小費文化：不需另給小費（部分居酒屋收お通し小菜費）";
        else if (curU === "KRW" || /seoul|busan|jeju|首爾|釜山|濟州|韓國/.test(toL) || tzL === "asia/seoul") tip = "🇰🇷 韓國無小費文化：餐廳與計程車均免給小費";
        else if (curU === "USD" || /new york|los angeles|san francisco|seattle|honolulu|guam|美國|紐約|洛杉磯|舊金山|夏威夷/.test(toL)) tip = "🇺🇸 美國小費文化：餐廳約 15–20%、房務/行李 US$2–5（建議備現鈔）";
        else if (curU === "CAD" || /vancouver|toronto|溫哥華|多倫多|加拿大/.test(toL)) tip = "🇨🇦 加拿大小費文化：餐廳約 15–18%、房務 CA$2–5";
        else if (curU === "GBP" || /london|英國|倫敦/.test(toL) || tzL === "europe/london") tip = "🇬🇧 英國：餐廳多含 12.5% 服務費；若未加收可給 10–12%";
        else if (curU === "CHF" || /zurich|switzerland|瑞士/.test(toL) || tzL === "europe/zurich") tip = "🇨🇭 瑞士：帳單已含服務費，通常只需湊整免找零";
        else if (curU === "EUR" || /paris|rome|milan|madrid|barcelona|lisbon|porto|munich|amsterdam|vienna|athens|prague|法國|巴黎|德國|義大利|西班牙|葡萄牙|荷蘭|奧地利|希臘/.test(toL)) tip = "🇪🇺 歐洲：無強制小費，滿意可湊整或給 5–10%（先看帳單是否含服務費）";
        else if (curU === "THB" || /bangkok|chiang mai|phuket|曼谷|清邁|普吉|泰國/.test(toL) || tzL === "asia/bangkok") tip = "🇹🇭 泰國建議給小額紙鈔小費：按摩 / 房務 ฿20–100（勿給硬幣）";
        else if (curU === "VND" || /hanoi|ho chi minh|da nang|河內|胡志明|峴港|富國島|越南/.test(toL)) tip = "🇻🇳 越南小額小費：按摩 / 導遊 / 房務可給 ₫20,000–50,000 紙鈔";
        else if (curU === "HKD" || curU === "MOP" || /hong kong|macau|香港|澳門/.test(toL)) tip = "🇭🇰 港澳：餐廳多已加收 10% 服務費，無須額外給小費";
        else if (curU === "SGD" || /singapore|新加坡/.test(toL)) tip = "🇸🇬 新加坡：餐廳已含 10% 服務費，免另給小費";
        else if (curU === "AUD" || curU === "NZD" || /sydney|melbourne|澳洲|紐西蘭/.test(toL)) tip = "🇦🇺 紐澳：非強制小費，高級餐廳可視服務給 ~10%";
        return tip ? ('<p class="hero-sub" style="margin-top:6px;color:#FCD34D;font-size:14px">💡 ' + hesc(tip) + '</p>') : '';
      })()
    + '</div>'
    + '<div class="telemetry">'
    + '<div class="tele-card"><div class="tele-k"><span>🕒 目的地真實時間</span><span id="tzLabel">' + hesc(t.timezone || "Asia/Taipei") + '</span></div><div class="tele-v" id="liveClock">--:--:--</div><div class="tele-sub" id="dualClockSub"></div><div class="tele-sub" id="liveNext">讀取行程時間軸…</div></div>'
    + '<div class="tele-card"><div class="tele-k"><span>🌤️ 即時氣象與預報</span><span id="wxLocLabel">' + hesc(t.to || "") + '</span></div><div class="tele-v" id="liveWxNow">偵測天氣中…</div><div class="tele-sub" id="liveWxDays"></div></div>'
    + '</div>'
    + '<div class="fx-card" id="fxCard"><div style="font-size:14.5px;color:#F4EFE4">💱 <strong id="fxRateTxt">讀取匯率…</strong></div><div class="fx-conv"><input type="number" id="fxForInp" class="fx-inp" value="1000" min="0" step="any"><span id="fxCurLbl" style="font-size:14px">JPY</span><span>⇄</span><input type="number" id="fxTwdInp" class="fx-inp" value="" min="0" step="any"><span style="font-size:14px">TWD</span></div></div>'
    + '</div>'
    + '</section>'
    + routeBarHtml
    + '<div class="tl-bar">' + dayTabsHtml
    + '<div class="mode-seg" id="modeSeg"><button type="button" class="active" data-mode="alt">交錯時間軸</button><button type="button" data-mode="vert">垂直單側軸</button></div>'
    + '</div>'
    + '<div class="tl-now-banner" id="nowBanner"><span class="pulse-dot"></span><span id="nowBannerTxt"></span></div>'
    + '<div class="tl-wrap" id="tlWrap">' + (timelineBody || '<p>尚無行程細項。</p>') + '</div>'
    + tripLogsHtml + tripLinksHtml + tripAttsHtml
    + '<footer>唯讀分享頁 · 行程、即時時間與氣象自動同步</footer></main>'
    + '<script>'
    + '(function(){'
    + 'var TRIP=' + clientPayload + ';'
    + 'var tz=TRIP.timezone||"Asia/Taipei",homeTz=TRIP.homeTimezone||"Asia/Taipei";'
    + 'document.querySelectorAll(".vid-card[data-ytid]").forEach(function(card){'
    + '  var btn=card.querySelector(".vid-play");if(!btn)return;'
    + '  btn.onclick=function(){var yid=card.getAttribute("data-ytid");card.innerHTML="<iframe src=\\"https://www.youtube-nocookie.com/embed/"+encodeURIComponent(yid)+"?autoplay=1\\" allow=\\"accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture\\" allowfullscreen></iframe>";};'
    + '});'
    + 'var modeSeg=document.getElementById("modeSeg");'
    + 'if(modeSeg){'
    + '  modeSeg.onclick=function(e){var b=e.target.closest("[data-mode]");if(!b)return;var m=b.getAttribute("data-mode");document.body.classList.toggle("tl-vert",m==="vert");modeSeg.querySelectorAll("button").forEach(function(x){x.classList.toggle("active",x===b);});try{localStorage.setItem("share:tlmode",m);}catch(err){}};'
    + '  try{if(localStorage.getItem("share:tlmode")==="vert"){document.body.classList.add("tl-vert");modeSeg.querySelectorAll("button").forEach(function(x){x.classList.toggle("active",x.getAttribute("data-mode")==="vert");});}}catch(err){}'
    + '}'
    + 'var activeDayFilter="all",activeRouteFilter=TRIP.activeRoute||"all",dayOverrides=Object.assign({},TRIP.dayRoutes||{});'
    + 'function effRouteForDay(dk){'
    + '  if(activeRouteFilter==="__all_raw__")return"all";'
    + '  if(dk==="tbd")return(activeRouteFilter==="__perday__"||activeRouteFilter==="all")?"all":activeRouteFilter;'
    + '  if(dayOverrides[dk])return dayOverrides[dk];'
    + '  if(activeRouteFilter==="__perday__")return TRIP.baseActiveRoute||"all";'
    + '  return activeRouteFilter||"all";'
    + '}'
    + 'function applyShareFilters(){'
    + '  document.querySelectorAll(".tl-day-sec").forEach(function(sec){'
    + '    var dk=sec.getAttribute("data-day")||"";'
    + '    var effR=effRouteForDay(dk);'
    + '    var hasVis=false;'
    + '    sec.querySelectorAll(".tl-item").forEach(function(el){'
    + '      if(el.classList.contains("is-deck")){'
    + '        var bar=el.querySelector(".tl-deck-bar"),dw=el.querySelector(".tl-deck-wrap");'
    + '        if(dw)dw.classList.toggle("is-flat",effR!=="all");'
    + '        if(effR==="all"){'
    + '          if(bar)bar.style.display="";'
    + '          var actBtn=el.querySelector("[data-sdecktab].active");'
    + '          var actKey=actBtn?actBtn.getAttribute("data-sdecktab"):"";'
    + '          el.querySelectorAll("[data-sdeckpane]").forEach(function(pn){pn.classList.toggle("active",pn.getAttribute("data-sdeckpane")===actKey);pn.style.display="";});'
    + '          el.querySelectorAll("[data-sdeckcard]").forEach(function(cd){cd.style.display="";});'
    + '          el.style.display="";hasVis=true;'
    + '        } else {'
    + '          if(bar)bar.style.display="none";'
    + '          var anyCard=false;'
    + '          el.querySelectorAll("[data-sdeckpane]").forEach(function(pn){'
    + '            var pHas=false;'
    + '            pn.querySelectorAll("[data-sdeckcard]").forEach(function(cd){'
    + '              var csr=cd.getAttribute("data-segroute")||"";'
    + '              var m=(!csr||csr===effR);'
    + '              cd.style.display=m?"":"none";'
    + '              if(m)pHas=true;'
    + '            });'
    + '            pn.style.display=pHas?"flex":"none";'
    + '            pn.classList.toggle("active",pHas);'
    + '            if(pHas)anyCard=true;'
    + '          });'
    + '          el.style.display=anyCard?"":"none";'
    + '          if(anyCard)hasVis=true;'
    + '        }'
    + '        return;'
    + '      }'
    + '      var sr=el.getAttribute("data-segroute")||"";'
    + '      var okR=(effR==="all"||!sr||sr===effR);'
    + '      el.style.display=okR?"":"none";'
    + '      if(okR)hasVis=true;'
    + '    });'
    + '    sec.querySelectorAll("[data-share-dr]").forEach(function(btn){'
    + '      var v=btn.getAttribute("data-share-dr")||"",sp=v.indexOf("|"),rk=sp>=0?v.slice(sp+1):"";'
    + '      btn.classList.toggle("active",rk===effR);'
    + '    });'
    + '    var okD=(activeDayFilter==="all"||dk===activeDayFilter);'
    + '    var hasDr=Boolean(sec.querySelector("[data-share-dr]"));'
    + '    sec.style.display=(okD&&(hasVis||hasDr))?"":"none";'
    + '  });'
    + '  recomputeShareBudget();'
    + '}'
    + 'function _sTwdMap(m){var r=window._shareFxRates,ks=Object.keys(m||{}),sum=0;for(var i=0;i<ks.length;i++){var k=ks[i],v=typeof m[k]==="number"?m[k]:(m[k]&&m[k].t)||0;if(!v)continue;if(k==="TWD"){sum+=v;continue;}if(!r||!(r[k]>0))return null;sum+=v/r[k];}return sum>0?Math.round(sum):null;}'
    + 'function recomputeShareBudget(){'
    + '  var tripByCur={},cashByCur={},cashTotalCnt=0;'
    + '  document.querySelectorAll(".tl-day-sec").forEach(function(sec){'
    + '    var dk=sec.getAttribute("data-day")||"";'
    + '    var dCur={},dCash={},dCashCnt=0;'
    + '    var cards=[];'
    + '    sec.querySelectorAll(".tl-item").forEach(function(el){'
    + '      if(el.style.display==="none")return;'
    + '      if(el.classList.contains("is-deck")){'
    + '        var dw=el.querySelector(".tl-deck-wrap"),isFlat=dw&&dw.classList.contains("is-flat");'
    + '        var scope=isFlat?el.querySelectorAll("[data-sdeckcard]"):el.querySelectorAll(".sdeck-pane.active [data-sdeckcard]");'
    + '        scope.forEach(function(cd){if(cd.style.display!=="none"){var pn=cd.closest(".sdeck-pane");if(!pn||pn.style.display!=="none")cards.push(cd);}});'
    + '      } else {var scd=el.querySelector("[data-sdeckcard]");if(scd&&scd.style.display!=="none")cards.push(scd);}'
    + '    });'
    + '    cards.forEach(function(cd){'
    + '      var amt=Number(cd.getAttribute("data-cost-amt")||0)||0;'
    + '      var cur=(cd.getAttribute("data-cost-cur")||"TWD")||"TWD";'
    + '      var paid=Number(cd.getAttribute("data-cost-paid")||0)||0;'
    + '      var st=cd.getAttribute("data-cost-status")||"";'
    + '      var pm=cd.getAttribute("data-cost-method")||"";'
    + '      if(st==="refunded")return;'
    + '      var pv=Math.min(amt||paid,st==="paid"?Math.max(amt,paid):paid);'
    + '      var rem=Math.max(0,Math.round((amt-pv)*100)/100);'
    + '      var cashDue=(st==="paid")?0:(amt>0?rem:0);'
    + '      var needsCash=(pm==="cash_only")&&(st!=="paid")&&(amt===0||cashDue>0);'
    + '      if(needsCash){'
    + '        dCashCnt++;if(dk!=="tbd")cashTotalCnt++;'
    + '        if(!TRIP.hideSens&&cashDue>0){dCash[cur]=Math.round(((dCash[cur]||0)+cashDue)*100)/100;if(dk!=="tbd")cashByCur[cur]=Math.round(((cashByCur[cur]||0)+cashDue)*100)/100;}'
    + '      }'
    + '      if(!TRIP.hideSens&&(amt>0||paid>0)){'
    + '        if(!dCur[cur])dCur[cur]={t:0,p:0,r:0};'
    + '        dCur[cur].t=Math.round((dCur[cur].t+amt)*100)/100;'
    + '        dCur[cur].p=Math.round((dCur[cur].p+pv)*100)/100;'
    + '        dCur[cur].r=Math.round((dCur[cur].r+rem)*100)/100;'
    + '        if(dk!=="tbd"){'
    + '          if(!tripByCur[cur])tripByCur[cur]={t:0,p:0,r:0};'
    + '          tripByCur[cur].t=Math.round((tripByCur[cur].t+amt)*100)/100;'
    + '          tripByCur[cur].p=Math.round((tripByCur[cur].p+pv)*100)/100;'
    + '          tripByCur[cur].r=Math.round((tripByCur[cur].r+rem)*100)/100;'
    + '        }'
    + '      }'
    + '    });'
    + '    var dEl=sec.querySelector("[data-daycost]");'
    + '    if(dEl){'
    + '      var dKeys=Object.keys(dCur);'
    + '      if(!TRIP.hideSens&&dKeys.length){'
    + '        var hasCashAmt=dKeys.some(function(k){return (dCash[k]||0)>0;});'
    + '        var dForeign=dKeys.some(function(k){return k!=="TWD";});'
    + '        var dTwd=dForeign?_sTwdMap(dCur):null;'
    + '        var dTxt=dKeys.map(function(k){return k+" "+Math.round(dCur[k].t).toLocaleString()+(dCash[k]?(" (現金 "+Math.round(dCash[k]).toLocaleString()+")"):"");}).join(" · ");'
    + '        if(dTwd!=null)dTxt+=" (≈ NT$"+dTwd.toLocaleString()+")";'
    + '        if(!hasCashAmt&&dCashCnt>0)dTxt+=" · 💵 "+dCashCnt+"處僅現金";'
    + '        dEl.textContent="· 💰 本日 "+dTxt;'
    + '      } else if(dCashCnt>0){dEl.textContent="· 💵 "+dCashCnt+"處僅現金";}'
    + '      else{dEl.textContent="";}'
    + '    }'
    + '  });'
    + '  var cChip=document.getElementById("shareCostChip");'
    + '  if(cChip&&!TRIP.hideSens){'
    + '    var cKeys=Object.keys(tripByCur);'
    + '    if(cKeys.length){'
    + '      var pax=Number(TRIP.travelers||0),cForeign=cKeys.some(function(k){return k!=="TWD";}),cTwd=cForeign?_sTwdMap(tripByCur):null;'
    + '      if(cKeys.length===1){'
    + '        var ck0=cKeys[0],cv0=tripByCur[ck0],cs="💰 "+ck0+" "+Math.round(cv0.t).toLocaleString();'
    + '        if(ck0!=="TWD"&&cTwd!=null)cs+=" (≈ NT$"+cTwd.toLocaleString()+")";'
    + '        if(pax>1)cs+=" · 每人 "+(ck0!=="TWD"?(ck0+" "):"")+Math.round(cv0.t/pax).toLocaleString();'
    + '        cChip.textContent=cs;'
    + '      } else {'
    + '        var cs="💰 "+cKeys.map(function(k){return k+" "+Math.round(tripByCur[k].t).toLocaleString();}).join(" + ");'
    + '        if(cTwd!=null)cs+=" · 共約 NT$"+cTwd.toLocaleString();'
    + '        if(pax>1&&cTwd!=null)cs+=" · 每人 NT$"+Math.round(cTwd/pax).toLocaleString();'
    + '        cChip.textContent=cs;'
    + '      }'
    + '      cChip.style.display="";'
    + '    } else {cChip.style.display="none";}'
    + '  }'
    + '  var cashChip=document.getElementById("shareCashChip");'
    + '  if(cashChip){'
    + '    if(cashTotalCnt>0){'
    + '      var ck=Object.keys(cashByCur),kForeign=ck.some(function(k){return k!=="TWD";}),kTwd=kForeign?_sTwdMap(cashByCur):null;'
    + '      var cLine=ck.map(function(k){return k+" "+Math.round(cashByCur[k]).toLocaleString();}).join(" + ");'
    + '      if(kTwd!=null)cLine+=(ck.length===1?(" (≈ NT$"+kTwd.toLocaleString()+")"):(" · 約 NT$"+kTwd.toLocaleString()));'
    + '      cashChip.textContent=(!TRIP.hideSens&&ck.length)?("💵 現金 "+cLine):("💵 "+cashTotalCnt+"處僅收現金");'
    + '      cashChip.style.display="";'
    + '    } else {cashChip.style.display="none";}'
    + '  }'
    + '}'
    + 'document.querySelectorAll("[data-sdecktab]").forEach(function(btn){'
    + '  btn.onclick=function(){'
    + '    var dp=(btn.getAttribute("data-sdecktab")||"").split("|");'
    + '    var deck=dp[0]?document.getElementById(dp[0]):null;if(!deck)return;'
    + '    deck.querySelectorAll("[data-sdecktab]").forEach(function(b){b.classList.toggle("active",b===btn);});'
    + '    deck.querySelectorAll("[data-sdeckpane]").forEach(function(p){p.classList.toggle("active",p.getAttribute("data-sdeckpane")===(dp[0]+"|"+dp[1]));});'
    + '    var tl=deck.closest(".tl-item");'
    + '    if(tl){'
    + '      var opp=tl.querySelector("[data-deckopp=\\""+dp[0]+"\\"]");'
    + '      if(opp&&btn.hasAttribute("data-deckwhen"))opp.textContent=btn.getAttribute("data-deckwhen")||"";'
    + '      if(btn.hasAttribute("data-deckstart"))tl.setAttribute("data-start",btn.getAttribute("data-deckstart")||"");'
    + '      if(btn.hasAttribute("data-deckend"))tl.setAttribute("data-end",btn.getAttribute("data-deckend")||"");'
    + '      if(typeof updateClock==="function")updateClock();'
    + '    }'
    + '    recomputeShareBudget();'
    + '  };'
    + '});'
    + 'function setShareRoute(rk){'
    + '  activeRouteFilter=rk||"all";'
    + '  var rb=document.getElementById("routeBar");'
    + '  if(rb){rb.querySelectorAll("[data-routefilter]").forEach(function(x){x.classList.toggle("active",x.getAttribute("data-routefilter")===activeRouteFilter);});}'
    + '  applyShareFilters();'
    + '  if(typeof updateClock==="function")updateClock();'
    + '}'
    + 'var routeBar=document.getElementById("routeBar");'
    + 'if(routeBar){routeBar.onclick=function(e){var b=e.target.closest("[data-routefilter]");if(!b)return;setShareRoute(b.getAttribute("data-routefilter"));};}'
    + 'document.querySelectorAll("[data-share-dr]").forEach(function(btn){'
    + '  btn.onclick=function(){'
    + '    var val=btn.getAttribute("data-share-dr")||"",sep=val.indexOf("|");if(sep<0)return;'
    + '    var dk=val.slice(0,sep),rk=val.slice(sep+1);'
    + '    var baseDef=(activeRouteFilter!=="all"&&activeRouteFilter!=="__all_raw__"&&activeRouteFilter!=="__perday__")?activeRouteFilter:(TRIP.baseActiveRoute||"all");'
    + '    if(rk===baseDef)delete dayOverrides[dk];else dayOverrides[dk]=rk;'
    + '    if(activeRouteFilter==="__all_raw__"||activeRouteFilter==="all")activeRouteFilter="__perday__";'
    + '    var rb=document.getElementById("routeBar");'
    + '    if(rb){rb.querySelectorAll("[data-routefilter]").forEach(function(x){x.classList.toggle("active",x.getAttribute("data-routefilter")===activeRouteFilter);});}'
    + '    applyShareFilters();'
    + '    if(typeof updateClock==="function")updateClock();'
    + '  };'
    + '});'
    + 'var dayTabs=document.getElementById("dayTabs");'
    + 'if(dayTabs){dayTabs.onclick=function(e){var b=e.target.closest("[data-dayfilter]");if(!b)return;activeDayFilter=b.getAttribute("data-dayfilter");dayTabs.querySelectorAll(".day-tab").forEach(function(x){x.classList.toggle("active",x===b);});applyShareFilters();};}'
    + 'applyShareFilters();'
    + 'function wallToEpoch(iso,zone){'
    + '  if(!iso)return NaN;var m=String(iso).trim().match(/^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2}))?)?/);'
    + '  if(!m)return NaN;var y=+m[1],mo=+m[2],d=+m[3],hh=+(m[4]||0),mm=+(m[5]||0),ss=+(m[6]||0);'
    + '  var utc=Date.UTC(y,mo-1,d,hh,mm,ss);if(!zone)return utc;'
    + '  try{var ps=new Intl.DateTimeFormat("en-US",{timeZone:zone,hour12:false,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"}).formatToParts(new Date(utc));'
    + '  var mp={};ps.forEach(function(p){if(p.type!=="literal")mp[p.type]=+p.value;});var hv=mp.hour===24?0:mp.hour;'
    + '  return utc-(Date.UTC(mp.year,mp.month-1,mp.day,hv,mp.minute,mp.second)-utc);}catch(e){return utc;}'
    + '}'
    + 'function tzOffHrs(zone){try{var now=new Date(),u=new Date(now.toLocaleString("en-US",{timeZone:"UTC"})),z=new Date(now.toLocaleString("en-US",{timeZone:zone}));return (z-u)/3600e3;}catch(e){return 0;}}'
    + 'function fmtDiff(ms){var sec=Math.max(0,Math.floor(ms/1000)),d=Math.floor(sec/86400),h=Math.floor((sec%86400)/3600),m=Math.floor((sec%3600)/60);if(d>0)return d+"天"+h+"小時";if(h>0)return h+"小時"+m+"分";return Math.max(1,m)+"分鐘";}'
    + 'function renderDualItemTimes(){'
    + '  var same=(tz===homeTz);'
    + '  document.querySelectorAll("[data-dual-at]").forEach(function(el){'
    + '    if(same){el.textContent="";return;}'
    + '    var ms=wallToEpoch(el.getAttribute("data-dual-at"),tz);if(isNaN(ms))return;'
    + '    try{var ht=new Intl.DateTimeFormat("zh-TW",{timeZone:homeTz,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(ms));'
    + '    el.textContent="🏠 家鄉 "+ht;}catch(e){}'
    + '  });'
    + '}'
    + 'renderDualItemTimes();'
    + 'function updateClock(){'
    + '  var now=Date.now();'
    + '  try{var clk=new Intl.DateTimeFormat("zh-TW",{timeZone:tz,month:"numeric",day:"numeric",weekday:"short",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(new Date(now));'
    + '  document.getElementById("liveClock").textContent=clk;}catch(e){document.getElementById("liveClock").textContent=new Date(now).toLocaleString();}'
    + '  var dualEl=document.getElementById("dualClockSub");'
    + '  if(dualEl){'
    + '    if(tz!==homeTz){'
    + '      try{var hClk=new Intl.DateTimeFormat("zh-TW",{timeZone:homeTz,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(new Date(now));'
    + '      var diffH=Math.round((tzOffHrs(tz)-tzOffHrs(homeTz))*10)/10;'
    + '      var diffTxt=diffH===0?"同時間":(diffH>0?("快 "+diffH+" 小時"):("慢 "+Math.abs(diffH)+" 小時"));'
    + '      dualEl.textContent="🏠 家鄉時間 "+hClk+"（"+diffTxt+"）";}catch(e){dualEl.textContent="";}'
    + '    }else{dualEl.textContent="";}'
    + '  }'
    + '  var items=Array.prototype.slice.call(document.querySelectorAll(".tl-item"));'
    + '  var liveItem=null,nextItem=null;'
    + '  items.forEach(function(el){'
    + '    el.classList.remove("is-done","is-live","is-next");'
    + '    var sr=el.getAttribute("data-segroute")||"";'
    + '    var sec=el.closest(".tl-day-sec"),secDk=sec?sec.getAttribute("data-day"):"";'
    + '    var er=effRouteForDay(secDk);'
    + '    var inRoute=(er==="all"||!sr||sr===er);'
    + '    var stS=el.getAttribute("data-start"),enS=el.getAttribute("data-end");'
    + '    var stMs=wallToEpoch(stS,tz),enMs=wallToEpoch(enS,tz);'
    + '    if(isNaN(enMs)&&!isNaN(stMs)){enMs=(stS&&stS.length>10)?(stMs+3600e3):(stMs+86400e3);}'
    + '    var state="up",lbl="";'
    + '    if(!isNaN(stMs)){'
    + '      if(now>enMs){state="done";lbl="✓ 已完成";el.classList.add("is-done");}'
    + '      else if(now>=stMs&&now<=enMs){state="live";lbl="● 進行中";el.classList.add("is-live");if(inRoute&&!liveItem)liveItem=el;}'
    + '      else if(inRoute&&!nextItem){state="next";lbl="⏳ "+fmtDiff(stMs-now)+"後";el.classList.add("is-next");nextItem={el:el,ms:stMs};}'
    + '      else{lbl="待出發";}'
    + '    }'
    + '    var p1=el.querySelector("[data-rt-pill]"),p2=el.querySelector("[data-rt-pill-m]"),pg=el.querySelector("[data-rt-prog]");'
    + '    if(p1){p1.className="rt-pill "+state;p1.textContent=lbl;}'
    + '    if(p2){p2.className="rt-pill mob-rt "+state;p2.textContent=lbl;}'
    + '    if(pg){if(state==="live"&&enMs>stMs){var pct=Math.max(4,Math.min(100,Math.round(((now-stMs)/(enMs-stMs))*100)));pg.className="rt-prog show";pg.innerHTML="<i style=\\"width:"+pct+"%\\"></i>";}else{pg.className="rt-prog";pg.innerHTML="";}}'
    + '  });'
    + '  var phaseEl=document.getElementById("rtPhase"),nextEl=document.getElementById("liveNext"),banEl=document.getElementById("nowBanner"),banTxt=document.getElementById("nowBannerTxt");'
    + '  if(TRIP.undecided){phaseEl.className="rt-phase";phaseEl.textContent="🗓️ 時間未定版本";nextEl.textContent="共 "+items.length+" 個行程節點";return;}'
    + '  var tripSt=wallToEpoch((TRIP.start||"")+"T00:00:00",tz),tripEn=wallToEpoch((TRIP.end||"")+"T23:59:59",tz);'
    + '  if(liveItem){'
    + '    var ttl=(liveItem.querySelector(".ttl")||{}).textContent||"";'
    + '    phaseEl.className="rt-phase live";phaseEl.textContent="● 旅途進行中";'
    + '    nextEl.textContent="現在進行："+ttl;'
    + '    banEl.className="tl-now-banner show";banTxt.textContent="目前正在進行："+ttl;'
    + '  }else if(nextItem){'
    + '    var ttlN=(nextItem.el.querySelector(".ttl")||{}).textContent||"";'
    + '    var isBeforeTrip=!isNaN(tripSt)&&now<tripSt;'
    + '    phaseEl.className=isBeforeTrip?"rt-phase":"rt-phase live";'
    + '    phaseEl.textContent=isBeforeTrip?("⏳ 距離出發 "+fmtDiff(tripSt-now)):"● 旅途進行中";'
    + '    nextEl.textContent="下一站 ("+fmtDiff(nextItem.ms-now)+"後)："+ttlN;'
    + '    banEl.className="tl-now-banner show";banTxt.textContent="下一站倒數 "+fmtDiff(nextItem.ms-now)+" · "+ttlN;'
    + '  }else if(!isNaN(tripEn)&&now>tripEn){'
    + '    phaseEl.className="rt-phase done";phaseEl.textContent="✓ 旅程已圓滿結束";'
    + '    nextEl.textContent="共完成 "+items.length+" 個行程站點";banEl.className="tl-now-banner";'
    + '  }else{phaseEl.className="rt-phase";phaseEl.textContent="已同步";nextEl.textContent="";}'
    + '}'
    + 'updateClock();setInterval(updateClock,1000);'
    + 'var CC_CUR={JP:"JPY",KR:"KRW",US:"USD",CA:"CAD",GB:"GBP",TH:"THB",VN:"VND",ID:"IDR",MY:"MYR",SG:"SGD",HK:"HKD",MO:"MOP",CN:"CNY",AU:"AUD",NZ:"NZD",CH:"CHF",NO:"NOK",SE:"SEK",DK:"DKK",FR:"EUR",DE:"EUR",IT:"EUR",ES:"EUR",PT:"EUR",NL:"EUR",BE:"EUR",AT:"EUR",GR:"EUR",FI:"EUR",IE:"EUR",TW:"TWD"};'
    + 'async function loadFx(cur){'
    + '  cur=String(cur||"").toUpperCase();'
    + '  try{'
    + '    var r=await fetch("https://open.er-api.com/v6/latest/TWD");if(!r.ok)return;'
    + '    var d=await r.json();if(!d||!d.rates)return;'
    + '    window._shareFxRates=d.rates;'
    + '    if(typeof recomputeShareBudget==="function")recomputeShareBudget();'
    + '    if(!cur||cur==="TWD"||!d.rates[cur])return;'
    + '    var twdToCur=d.rates[cur],curToTwd=1/twdToCur;'
    + '    var card=document.getElementById("fxCard"),txt=document.getElementById("fxRateTxt"),fInp=document.getElementById("fxForInp"),tInp=document.getElementById("fxTwdInp"),lbl=document.getElementById("fxCurLbl");'
    + '    if(!card||!fInp||!tInp)return;'
    + '    lbl.textContent=cur;'
    + '    var perUnit=curToTwd>=1?curToTwd.toFixed(2):curToTwd.toFixed(3);'
    + '    txt.textContent="即時匯率：1 "+cur+" ≈ NT$"+perUnit+"（NT$100 ≈ "+Math.round(100*twdToCur)+" "+cur+"）";'
    + '    var defAmt=twdToCur>=10?1000:100;fInp.value=defAmt;tInp.value=Math.round(defAmt*curToTwd);'
    + '    fInp.oninput=function(){var v=parseFloat(fInp.value);tInp.value=isNaN(v)?"":Math.round(v*curToTwd*10)/10;};'
    + '    tInp.oninput=function(){var v=parseFloat(tInp.value);fInp.value=isNaN(v)?"":Math.round(v*twdToCur*10)/10;};'
    + '    card.classList.add("show");'
    + '  }catch(e){}'
    + '}'
    + '(function(){var fc=TRIP.currency&&String(TRIP.currency).toUpperCase()!=="TWD"?TRIP.currency:"";if(!fc){document.querySelectorAll("[data-cost-cur]").forEach(function(el){var c=el.getAttribute("data-cost-cur");if(c&&c!=="TWD"&&!fc)fc=c;});}if(fc)loadFx(fc);})();'
    + 'function wIcon(c){c=+c;if(c===0)return"☀️";if(c<=3)return"⛅";if(c<=48)return"🌫️";if(c<=67)return"🌧️";if(c<=77)return"❄️";if(c<=82)return"🌦️";if(c<=86)return"🌨️";return"⛈️";}'
    + 'function wDesc(c){c=+c;if(c===0)return"晴朗";if(c<=2)return"多雲時晴";if(c===3)return"陰天多雲";if(c<=48)return"起霧";if(c<=55)return"毛毛雨";if(c<=67)return"下雨";if(c<=77)return"降雪";if(c<=82)return"陣雨";return"雷雨";}'
    + 'async function geoSearch(q,lang){try{var r=await fetch("https://geocoding-api.open-meteo.com/v1/search?count=1&language="+(lang||"zh")+"&name="+encodeURIComponent(q));if(!r.ok)return null;var d=await r.json();return (d.results&&d.results[0])||null;}catch(e){return null;}}'
    + 'async function resolveGeo(name){'
    + '  if(TRIP.gpxCoord)return {latitude:TRIP.gpxCoord.lat,longitude:TRIP.gpxCoord.lon,name:name||"目的地",timezone:tz};'
    + '  var clean=String(name||"").trim();if(!clean)return null;'
    + '  var cands=[clean];'
    + '  var stripped=clean.replace(/^(台灣|臺灣)?(台北|臺北|新北|桃園|台中|臺中|台南|臺南|高雄|基隆|新竹|嘉義|南投|彰化|雲林|屏東|宜蘭|花蓮|台東|臺東|澎湖|金門|連江)[市縣]?/,"").trim();'
    + '  if(stripped&&cands.indexOf(stripped)<0)cands.push(stripped);'
    + '  clean.split(/[·・→\\-\\s,，/]+/).forEach(function(p){if(p&&cands.indexOf(p)<0)cands.push(p);});'
    + '  if(stripped.length>=4){for(var l=Math.min(4,stripped.length);l>=2;l--){for(var i=0;i<=stripped.length-l;i++){var sub=stripped.slice(i,i+l);if(cands.indexOf(sub)<0)cands.push(sub);}}}'
    + '  for(var i=0;i<cands.length;i++){var g=await geoSearch(cands[i],"zh")||await geoSearch(cands[i],"en");if(g)return g;}'
    + '  return null;'
    + '}'
    + 'async function loadWeather(){'
    + '  var nowEl=document.getElementById("liveWxNow"),daysEl=document.getElementById("liveWxDays");'
    + '  try{'
    + '    var g=await resolveGeo(TRIP.to);'
    + '    if(!g){nowEl.textContent="暫無目的地座標";return;}'
    + '    if(!TRIP.timezone&&g.timezone){tz=g.timezone;document.getElementById("tzLabel").textContent=tz;renderDualItemTimes();updateClock();}'
    + '    if(!TRIP.currency&&g.country_code&&CC_CUR[g.country_code])loadFx(CC_CUR[g.country_code]);'
    + '    var base="https://api.open-meteo.com/v1/forecast?latitude="+g.latitude+"&longitude="+g.longitude+"&timezone=auto&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code,sunrise,sunset&hourly=temperature_2m,precipitation_probability,weather_code";'
    + '    var url=base;'
    + '    var today=new Date();'
    + '    if(!TRIP.undecided&&TRIP.start&&TRIP.end){'
    + '      var sDt=new Date(TRIP.start+"T00:00:00"),eDt=new Date(TRIP.end+"T00:00:00");'
    + '      if((sDt-today)/864e5<=14&&(eDt-today)/864e5>=-2){url=base+"&start_date="+TRIP.start+"&end_date="+TRIP.end;}'
    + '    }'
    + '    var r=await fetch(url);if(!r.ok)throw new Error("wx");var d=await r.json();'
    + '    if(d.current){nowEl.textContent="當地現況 "+wIcon(d.current.weather_code)+" "+Math.round(d.current.temperature_2m)+"°C · "+wDesc(d.current.weather_code);}'
    + '    var dy=d.daily||{},times=dy.time||[];'
    + '    var sumHtml=[],rainAlert=false,rainDays=[];'
    + '    times.slice(0,5).forEach(function(dt,idx){'
    + '      var hi=Math.round((dy.temperature_2m_max||[])[idx]),lo=Math.round((dy.temperature_2m_min||[])[idx]),wc=(dy.weather_code||[])[idx],pr=(dy.precipitation_probability_max||[])[idx];'
    + '      var sr=((dy.sunrise||[])[idx]||"").slice(11,16),ss=((dy.sunset||[])[idx]||"").slice(11,16);'
    + '      var pParts=dt.split("-");var dShort=(+pParts[1])+"/"+(+pParts[2]);'
    + '      var chip=dShort+" "+wIcon(wc)+" "+lo+"–"+hi+"°C"+(pr!=null?" 💧"+pr+"%":"");'
    + '      if(pr>=40){rainAlert=true;rainDays.push(dt);}'
    + '      sumHtml.push("<span>"+chip+"</span>");'
    + '      document.querySelectorAll("[data-daywx=\\""+dt+"\\"]").forEach(function(el){el.textContent=wIcon(wc)+" "+lo+"–"+hi+"°C"+(pr!=null?" · 💧"+pr+"%":"")+(sr&&ss?" · 🌅"+sr+" 🌇"+ss:"");});'
    + '      document.querySelectorAll("[data-tabwx=\\""+dt+"\\"]").forEach(function(el){el.textContent=wIcon(wc)+" "+lo+"–"+hi+"°";});'
    + '    });'
    + '    var rainKey=(TRIP.routes||[]).find(function(r){var k=String(r||"").toLowerCase();return k==="rain"||k==="rainy"||k.indexOf("雨")>=0;})||"";'
    + '    var pendingRain=rainKey?rainDays.filter(function(dt){return effRouteForDay(dt)!==rainKey;}):[];'
    + '    if(rainAlert){'
    + '      var rLbl=pendingRain.map(function(dt){var p=dt.split("-");return (+p[1])+"/"+(+p[2]);}).join("、");'
    + '      var rainBtn=pendingRain.length?("<button type=\\"button\\" class=\\"wx-rain-btn\\" id=\\"wxRainSwitch\\">切換 "+rLbl+" 到雨天備案 ↗</button>"):"";'
    + '      sumHtml.push("<span class=\\"wx-warn\\">☔ 部分時段降雨機率偏高，建議備妥雨具或啟用備案 "+rainBtn+"</span>");'
    + '    }'
    + '    daysEl.innerHTML=sumHtml.join("");'
    + '    var swBtn=document.getElementById("wxRainSwitch");'
    + '    if(swBtn&&rainKey&&pendingRain.length){swBtn.onclick=function(){pendingRain.forEach(function(dt){dayOverrides[dt]=rainKey;});setShareRoute("__perday__");swBtn.style.display="none";var rb=document.getElementById("routeBar");if(rb)rb.scrollIntoView({behavior:"smooth",block:"nearest"});};}'
    + '    var hr=d.hourly||{},hTime=hr.time||[];'
    + '    if(hTime.length){'
    + '      document.querySelectorAll("[data-wx-at]").forEach(function(slot){'
    + '        var raw=slot.getAttribute("data-wx-at")||"";if(raw.length<13)return;'
    + '        var targetHour=raw.slice(0,13)+":00";'
    + '        var hiIdx=hTime.indexOf(targetHour);if(hiIdx<0)return;'
    + '        var temp=Math.round(hr.temperature_2m[hiIdx]),wc=hr.weather_code[hiIdx],pr=hr.precipitation_probability?hr.precipitation_probability[hiIdx]:null;'
    + '        var isRain=(pr!=null&&pr>=40)||wc>=51;'
    + '        slot.innerHTML="<span class=\\"wx-chip"+(isRain?" rain":"")+"\\">"+wIcon(wc)+" "+temp+"°C"+(pr!=null?" · 💧"+pr+"%":"")+"</span>";'
    + '      });'
    + '    }'
    + '  }catch(e){nowEl.textContent="氣象載入失敗，請稍後重整";}'
    + '}'
    + 'loadWeather();'
    + 'if("serviceWorker"in navigator){navigator.serviceWorker.register("/sw.js").catch(function(){});}'
    + 'var offBtn=document.getElementById("offlineSaveBtn");'
    + 'if(offBtn){offBtn.onclick=async function(){'
    + '  if(!("caches"in window)){offBtn.textContent="此瀏覽器不支援離線";return;}'
    + '  offBtn.disabled=true;offBtn.textContent="打包中…";'
    + '  try{'
    + '    var c=await caches.open("travel-offline-v1");'
    + '    var pRes=await fetch(location.pathname,{cache:"no-store"});'
    + '    if(!pRes.ok)throw new Error("http "+pRes.status);'
    + '    await c.put(new Request(location.origin+location.pathname),pRes);'
    + '    var urls=[];document.querySelectorAll("a[href*=\\"/files/\\"],video[src*=\\"/files/\\"],audio[src*=\\"/files/\\"]").forEach(function(el){var u=el.getAttribute("href")||el.getAttribute("src");if(u&&urls.indexOf(u)<0)urls.push(u);});'
    + '    var saved=0;for(var i=0;i<urls.length;i++){try{var fr=await fetch(urls[i]);if(fr.ok){await c.put(new Request(location.origin+urls[i]),fr);saved++;}}catch(e){}}'
    + '    offBtn.textContent="✓ 已離線打包"+(saved?" ("+saved+" 檔)":"");'
    + '  }catch(e){offBtn.textContent="離線打包失敗";}'
    + '  offBtn.disabled=false;'
    + '};}'
    + 'async function hydrateSharePhoto(){'
    + '  var img=document.getElementById("shareHeroImg");if(!img)return;'
    + '  var city=(img.getAttribute("data-city")||"").trim();if(!city)return;'
    + '  var k=city.toLowerCase();'
    + '  try{var cached=localStorage.getItem("photo3:"+k);if(cached){img.src=cached;img.style.opacity="";return;}}catch(e){}'
    + '  var bad=function(u){return !u||/\\.(svg|tif|tiff)(\\?|$)/i.test(u)||/(flag_of|locator|coat_of_arms|emblem|sentinel-2|logo|symbol|blank_map|location_map)/i.test(u);};'
    + '  var aliases={"溪頭":"溪頭自然教育園區","日月潭":"日月潭","伊達邵":"伊達邵","阿里山":"阿里山國家森林遊樂區","太魯閣":"太魯閣國家公園","墾丁":"墾丁國家公園","清境":"清境農場","合歡山":"合歡山","九份":"九份"};'
    + '  var cands=[],pushC=function(s){s=String(s||"").trim();if(s&&cands.indexOf(s)<0)cands.push(s);};'
    + '  pushC(city);'
    + '  var parts=city.split(/[·・\\/,|→\\s-]+/).map(function(s){return s.trim();}).filter(Boolean);'
    + '  for(var i=parts.length-1;i>=0;i--){'
    + '    var p=parts[i],st=p.replace(/^(台灣|臺灣)?(台北|臺北|新北|桃園|台中|臺中|台南|臺南|高雄|基隆|新竹|嘉義|南投|彰化|雲林|屏東|宜蘭|花蓮|台東|臺東|澎湖|金門|連江)[市縣]?/,"").trim();'
    + '    if(st&&aliases[st])pushC(aliases[st]);if(st.length>=2)pushC(st);if(aliases[p])pushC(aliases[p]);pushC(p);'
    + '  }'
    + '  cands=cands.slice(0,6);'
    + '  var wExact=async function(lg,t){try{var r=await fetch("https://"+lg+".wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=1000&titles="+encodeURIComponent(t));if(r.ok){var d=await r.json(),pg=(d.query&&d.query.pages)||{},f=pg[Object.keys(pg)[0]],s=f&&f.thumbnail&&f.thumbnail.source;if(s&&!bad(s))return s;}}catch(e){}return "";};'
    + '  var wSearch=async function(lg,q){try{var r=await fetch("https://"+lg+".wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrsearch="+encodeURIComponent(q)+"&gsrlimit=4&prop=pageimages&piprop=thumbnail&pithumbsize=1000");if(r.ok){var d=await r.json(),ps=Object.values((d.query&&d.query.pages)||{}).sort(function(a,b){return (a.index||0)-(b.index||0);});for(var j=0;j<ps.length;j++){var s=ps[j].thumbnail&&ps[j].thumbnail.source;if(s&&!bad(s))return s;}}}catch(e){}return "";};'
    + '  var url="";'
    + '  for(var ci=0;ci<cands.length&&!url;ci++){var c=cands[ci],lgs=/[\\u4e00-\\u9fff]/.test(c)?["zh","en"]:["en","zh"];for(var li=0;li<lgs.length&&!url;li++){url=await wExact(lgs[li],c);}}'
    + '  for(var cj=0;cj<Math.min(3,cands.length)&&!url;cj++){var cq=cands[cj],lgs2=/[\\u4e00-\\u9fff]/.test(cq)?["zh","en"]:["en","zh"];for(var l2=0;l2<lgs2.length&&!url;l2++){url=await wSearch(lgs2[l2],cq);}}'
    + '  if(!url){try{var cr=await fetch("https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrnamespace=6&gsrsearch="+encodeURIComponent((cands[0]||city)+" filetype:bitmap")+"&gsrlimit=4&prop=imageinfo&iiprop=url|mime&iiurlwidth=1000");if(cr.ok){var cd=await cr.json(),cp=Object.values((cd.query&&cd.query.pages)||{}).sort(function(a,b){return (a.index||0)-(b.index||0);});for(var k2=0;k2<cp.length;k2++){var info=cp[k2].imageinfo&&cp[k2].imageinfo[0],cu=info&&(info.thumburl||info.url);if(cu&&!bad(cu)){url=cu;break;}}}}catch(e){}}'
    + '  if(url){img.src=url;img.style.opacity="";try{localStorage.setItem("photo3:"+k,url);}catch(e){}}'
    + '}'
    + 'hydrateSharePhoto();'
    + '})();'
    + '</script></body></html>';
}
// Minimal, standards-happy ICS: one all-day event per trip + uncompleted deadlines.
function icsEscape(s) { return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function buildIcs(store) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const tripEvs = Object.values(store.trips || {}).filter((t) => isDate(t.start) && isDate(t.end)).map((t) => {
    let desc = (t.segments || []).slice().sort(segCmp)
      .map((s) => {
        const gInfo = (s.gpx && s.gpx.distanceKm) ? ` [${Number(s.gpx.distanceKm).toFixed(1)}km, +${Math.round(s.gpx.gainM || 0)}m]` : "";
        return (s.type || "plan") + ": " + (s.name || "") + gInfo + (s.note ? " — " + s.note : "");
      }).join("\n");
    if (t.timezone) desc = (desc ? desc + "\n" : "") + "Timezone: " + t.timezone;
    return ["BEGIN:VEVENT",
      "UID:" + t.id + "@travel-hub",
      "DTSTAMP:" + stamp,
      "DTSTART;VALUE=DATE:" + t.start.replace(/-/g, ""),
      "DTEND;VALUE=DATE:" + addDay(t.end).replace(/-/g, ""),   // all-day DTEND is exclusive
      "SUMMARY:" + icsEscape("Trip: " + (t.label || t.to || "Travel")),
      desc ? "DESCRIPTION:" + icsEscape(desc) : "",
      "END:VEVENT"].filter(Boolean).join("\r\n");
  });
  const dlLabels = { lottery: "抽籤", cancel: "免費取消截止", payment: "付款/扣款", checkin: "開放報到", apply: "申請期限", doc: "證件效期", custom: "期限提醒" };
  const dlEvs = collectAllDeadlines(store, { days: 365, includeDone: false }).filter((d) => isDate(d.at.slice(0, 10))).map((d) => {
    const dt = d.at.slice(0, 10);
    const kind = dlLabels[d.type] || "期限";
    const summary = `[888travel ${kind}] ${d.segName || d.tripLabel || "提醒"}${d.note ? " · " + d.note : ""}`;
    const desc = [d.tripLabel ? ("旅程：" + d.tripLabel) : "", d.segName ? ("細項：" + d.segName) : "", d.note || ""].filter(Boolean).join("\n");
    return ["BEGIN:VEVENT",
      "UID:dl-" + String(d.did).replace(/[^a-zA-Z0-9_-]/g, "") + "@travel-hub",
      "DTSTAMP:" + stamp,
      "DTSTART;VALUE=DATE:" + dt.replace(/-/g, ""),
      "DTEND;VALUE=DATE:" + addDay(dt).replace(/-/g, ""),
      "SUMMARY:" + icsEscape(summary),
      desc ? "DESCRIPTION:" + icsEscape(desc) : "",
      "END:VEVENT"].filter(Boolean).join("\r\n");
  });
  const ev = [...tripEvs, ...dlEvs].join("\r\n");
  return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//888travel//EN\r\nCALSCALE:GREGORIAN\r\nX-WR-CALNAME:888漫步旅遊 · 888travel\r\nX-WR-TIMEZONE:Asia/Taipei\r\n" + ev + "\r\nEND:VCALENDAR\r\n";
}

// --- Multi-Tenant Storage & Namespace Accessors ---
async function loadTenantStore(env, uid) {
  const targetUid = uid || "usr_admin";
  const raw = await env.TRIPS.get("store:" + targetUid);
  if (raw) {
    try { return JSON.parse(raw); } catch(e) {}
  }
  // Backward compatibility fallback for admin
  if (targetUid === "usr_admin") {
    const legacy = await env.TRIPS.get("store");
    if (legacy) {
      try { return JSON.parse(legacy); } catch(e) {}
    }
  }
  return { trips: {}, seenEmails: {}, deletedSegs: {} };
}

async function saveTenantStore(env, uid, store) {
  const targetUid = uid || "usr_admin";
  const str = JSON.stringify(store);
  await env.TRIPS.put("store:" + targetUid, str);
  // Mirror to legacy store if admin for backward compatibility with external scripts
  if (targetUid === "usr_admin") {
    await env.TRIPS.put("store", str);
  }
}

async function loadStore(env, uid) {
  return await loadTenantStore(env, uid || "usr_admin");
}
async function saveStore(env, store, uid) {
  return await saveTenantStore(env, uid || "usr_admin", store);
}

// --- System Configuration ---
async function getSystemConfig(env) {
  const raw = await env.TRIPS.get("system:config");
  if (raw) {
    try { return JSON.parse(raw); } catch(e) {}
  }
  const adminEmail = (await env.TRIPS.get("auth_email")) || null;
  return {
    allow_registration: false,
    admin_email: adminEmail ? adminEmail.toLowerCase().trim() : null,
    shared_ai_pool: false,
    version: 2
  };
}

async function saveSystemConfig(env, cfg) {
  await env.TRIPS.put("system:config", JSON.stringify(cfg));
}

// --- User Management ---
async function getUserByEmail(env, email) {
  if (!email) return null;
  const raw = await env.TRIPS.get("user:by_email:" + email.toLowerCase().trim());
  if (raw) {
    try { return JSON.parse(raw); } catch(e) {}
  }
  return null;
}

async function getUserById(env, uid) {
  if (!uid) return null;
  const raw = await env.TRIPS.get("user:by_id:" + uid);
  if (raw) {
    try { return JSON.parse(raw); } catch(e) {}
  }
  return null;
}

async function saveUser(env, user) {
  const emailKey = user.email.toLowerCase().trim();
  await env.TRIPS.put("user:by_email:" + emailKey, JSON.stringify(user));
  await env.TRIPS.put("user:by_id:" + user.uid, JSON.stringify(user));
}

async function listAllUsers(env) {
  try {
    const list = await env.TRIPS.list({ prefix: "user:by_id:" });
    const users = [];
    for (const key of list.keys) {
      const raw = await env.TRIPS.get(key.name);
      if (raw) {
        try {
          const u = JSON.parse(raw);
          users.push({
            uid: u.uid,
            email: u.email,
            role: u.role || "user",
            status: u.status || "active",
            createdAt: u.createdAt || 0
          });
        } catch(e) {}
      }
    }
    return users.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  } catch(e) {
    return [];
  }
}

// --- Dynamic Session Management ---
async function createSession(env, user, extra = {}) {
  const token = "s_" + crypto.randomUUID().replace(/-/g, "") + randHex(12);
  const sessionData = {
    uid: user.uid,
    email: user.email,
    role: user.role || "user",
    ...(extra && extra.authMethod ? { authMethod: extra.authMethod } : {}),
    ...(extra && extra.passkeyId ? { passkeyId: extra.passkeyId } : {}),
    ...(extra && typeof extra.passkeyRegisteredAt === "number" ? { passkeyRegisteredAt: extra.passkeyRegisteredAt } : {}),
    createdAt: Date.now(),
    expiresAt: Date.now() + 2592000000 // 30 days
  };
  await env.TRIPS.put("session:" + token, JSON.stringify(sessionData), { expirationTtl: 2592000 });
  return token;
}

async function resolveSessionToken(token, env) {
  if (!token) return null;

  // 1. Dynamic multi-tenant session token
  if (token.startsWith("s_")) {
    const raw = await env.TRIPS.get("session:" + token);
    if (raw) {
      try {
        const s = JSON.parse(raw);
        if (s && s.uid) {
          if (s.passkeyId) {
            const revBefore = await env.TRIPS.get("passkey_revoked_before:" + s.passkeyId);
            const sessionGen = typeof s.passkeyRegisteredAt === "number" ? s.passkeyRegisteredAt : (s.createdAt || 0);
            if (revBefore && sessionGen <= Number(revBefore)) return null;
          } else if (!s.authMethod) {
            const rawCutoff = await env.TRIPS.get("user_legacy_cutoff:" + s.uid);
            if (rawCutoff) {
              let minTs = 0, maxTs = Number(rawCutoff) || 0;
              try {
                const parsed = JSON.parse(rawCutoff);
                if (parsed && typeof parsed === "object") {
                  minTs = Number(parsed.min) || 0;
                  maxTs = Number(parsed.max) || 0;
                }
              } catch (e) {}
              const ct = s.createdAt || 0;
              if (maxTs && ct >= minTs && ct <= maxTs) return null;
            }
          }
          return s;
        }
      } catch(e) {}
    }
  }

  // 2. Legacy admin password hash session fallback
  const stored = await env.TRIPS.get("auth");
  if (stored && token === stored) {
    const storedEmail = ((await env.TRIPS.get("auth_email")) || "admin@local").trim().toLowerCase();
    let adminUser = await getUserByEmail(env, storedEmail);
    if (!adminUser) {
      adminUser = {
        uid: "usr_admin",
        email: storedEmail,
        passwordHash: stored,
        role: "admin",
        status: "active",
        createdAt: Date.now()
      };
      await saveUser(env, adminUser);
    }
    return { uid: adminUser.uid, email: adminUser.email, role: "admin" };
  }

  return null;
}

async function resolveSession(request, env) {
  const header = request.headers.get("X-Auth") || "";
  const m = (request.headers.get("Cookie") || "").match(/(?:^|;\s*)tk=([^;]+)/);
  const cookie = m ? m[1] : "";
  const token = header || cookie;
  return resolveSessionToken(token, env);
}

// --- Auto Migration for Existing Single-User Installations ---
async function ensureMultiTenantMigration(env) {
  const cfg = await env.TRIPS.get("system:config");
  if (cfg) return; // already migrated or configured

  const storedAuth = await env.TRIPS.get("auth");
  const storedEmail = (await env.TRIPS.get("auth_email")) || "";
  if (storedAuth) {
    const adminUid = "usr_admin";
    const adminEmail = storedEmail.trim().toLowerCase() || "admin@local";
    const adminUser = {
      uid: adminUid,
      email: adminEmail,
      passwordHash: storedAuth,
      role: "admin",
      status: "active",
      createdAt: Date.now()
    };
    await saveUser(env, adminUser);

    const legacyStore = await env.TRIPS.get("store");
    if (legacyStore) {
      const existing = await env.TRIPS.get("store:" + adminUid);
      if (!existing) {
        await env.TRIPS.put("store:" + adminUid, legacyStore);
      }
    }

    await saveSystemConfig(env, {
      allow_registration: false,
      admin_email: adminEmail,
      shared_ai_pool: false,
      version: 2
    });
  }
}

// Optional Turnstile bot verification
async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET_KEY) return true;
  if (!token) return false;
  try {
    const formData = new FormData();
    formData.append("secret", env.TURNSTILE_SECRET_KEY);
    formData.append("response", token);
    if (ip) formData.append("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: formData
    });
    const d = await res.json();
    return !!d.success;
  } catch(e) {
    return false;
  }
}

async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Successful login: return the token AND set a durable HttpOnly session cookie
function okLogin(token, user, status = 200) {
  const payload = { ok: true, token };
  if (user) {
    payload.user = {
      uid: user.uid,
      email: user.email,
      displayName: user.displayName || user.email,
      role: user.role || "user"
    };
  }
  const r = cors(json(payload, status));
  r.headers.append("Set-Cookie", `tk=${token}; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax`);
  return r;
}

const usedPasskeyChallenges = new Map();
const inFlightRegisterChallenges = new Set();
function isChallengeMarkedUsed(challengeId) {
  const now = Date.now();
  for (const [k, exp] of usedPasskeyChallenges) {
    if (exp <= now) usedPasskeyChallenges.delete(k);
  }
  return usedPasskeyChallenges.has(challengeId);
}
function markChallengeUsed(challengeId) {
  if (isChallengeMarkedUsed(challengeId)) return false;
  while (usedPasskeyChallenges.size >= 2048) {
    const oldest = usedPasskeyChallenges.keys().next().value;
    if (oldest === undefined) break;
    usedPasskeyChallenges.delete(oldest);
  }
  usedPasskeyChallenges.set(challengeId, Date.now() + 310000);
  return true;
}
async function revokeActivePasskeySessions(env, uid, credId, revTs, callerToken, maxReads = 25, legacyRange = null) {
  let cursor;
  let reads = 0;
  do {
    const listed = await env.TRIPS.list({ prefix: "session:", ...(cursor ? { cursor } : {}) });
    for (const k of listed.keys || []) {
      const tok = k.name.slice("session:".length);
      if (callerToken && tok === callerToken) continue;
      if (++reads > maxReads) return;
      const raw = await env.TRIPS.get(k.name);
      if (!raw) continue;
      let s = null;
      try { s = JSON.parse(raw); } catch (e) { s = null; }
      if (!s) continue;
      const gen = typeof s.passkeyRegisteredAt === "number" ? s.passkeyRegisteredAt : (s.createdAt || 0);
      const isMatchingPasskey = s.passkeyId === credId && gen <= revTs;
      const ct = s.createdAt || 0;
      const isLegacyUntagged = legacyRange && s.uid === uid && !s.passkeyId && !s.authMethod && ct >= legacyRange.min && ct <= legacyRange.max;
      if (isMatchingPasskey || isLegacyUntagged) {
        await env.TRIPS.delete(k.name);
      }
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
}
async function consumePasskeyChallenge(env, challengeId, usedMeta = null) {
  markChallengeUsed(challengeId);
  await Promise.all([
    env.TRIPS.put("pk_chal_used:" + challengeId, usedMeta ? JSON.stringify(usedMeta) : "1", { expirationTtl: 360 }),
    env.TRIPS.delete("pk_chal:" + challengeId)
  ]);
}
function noStore(res) {
  const h = new Headers(res.headers);
  h.set("Cache-Control", "no-store, max-age=0");
  return new Response(res.body, { status: res.status, headers: h });
}
async function getPasskeyUsage(env, credId) {
  const raw = await env.TRIPS.get("passkey_usage:" + credId);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function savePasskeyUsage(env, credId, usage) {
  const prev = await getPasskeyUsage(env, credId).catch(() => null);
  const nextCounter = Math.max(
    (prev && typeof prev.counter === "number") ? prev.counter : 0,
    (usage && typeof usage.counter === "number") ? usage.counter : 0
  );
  const nextLastUsed = Math.max(
    (prev && prev.lastUsedAt) || 0,
    (usage && usage.lastUsedAt) || 0
  ) || null;
  await env.TRIPS.put("passkey_usage:" + credId, JSON.stringify({ counter: nextCounter, lastUsedAt: nextLastUsed }));
}
async function getPasskeyName(env, credId) {
  const raw = await env.TRIPS.get("passkey_name:" + credId);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function savePasskeyName(env, credId, name) {
  await env.TRIPS.put("passkey_name:" + credId, JSON.stringify({ name }));
}

// --- WebAuthn / Passkey Cryptographic Helpers ---
function getPasskeyRpId(url, env) {
  if (env && env.WEBAUTHN_RP_ID) return String(env.WEBAUTHN_RP_ID).trim();
  return url.hostname;
}
function getPasskeyOrigin(url, env) {
  if (env && env.WEBAUTHN_ORIGIN) return String(env.WEBAUTHN_ORIGIN).trim().replace(/\/+$/, "");
  return url.origin;
}
function toB64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64Url(str) {
  const s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function isValidB64Url(v) {
  return typeof v === "string" && v.length > 0 && v.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(v);
}
function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function formatUuid(bytes) {
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
const KNOWN_AAGUIDS = {
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": { name: "iCloud Keychain" },
  "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": { name: "iCloud Keychain" },
  "adce0002-35bc-c60a-648b-0b25f1f05503": { name: "Chrome on macOS" },
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": { name: "Google Password Manager" },
  "bada5566-a7aa-401f-bd96-45619a55120d": { name: "1Password" },
  "d548826e-79b4-db40-a3d8-11116f7e8349": { name: "Bitwarden" },
  "531126d6-e717-415c-9320-3d9aa6981239": { name: "Dashlane" },
  "08987058-cadc-4b81-b6e1-30de50dcbe96": { name: "Windows Hello" },
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": { name: "Windows Hello" },
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": { name: "Windows Hello" },
  "fa2b99dc-9e39-4257-8f92-4a30d23c4118": { name: "YubiKey 5" },
  "cb69481e-8ff7-4039-93ec-0a2729a154a8": { name: "YubiKey 5" },
  "2fc0579f-8113-47ea-b116-bb5a8db9202a": { name: "YubiKey 5" }
};
function inferDevicePasskeyName(ua) {
  if (/iPhone/i.test(ua)) return "iPhone Passkey";
  if (/iPad/i.test(ua)) return "iPad Passkey";
  if (/Macintosh|Mac OS/i.test(ua)) return "Mac Passkey";
  if (/Android/i.test(ua)) return "Android Passkey";
  if (/Windows/i.test(ua)) return "Windows Passkey";
  return "Unknown passkey provider";
}
function resolveAaguidProvider(aaguid, deviceFallback) {
  if (!aaguid || aaguid === "00000000-0000-0000-0000-000000000000") {
    return { name: deviceFallback || "Unknown passkey provider", icon: "" };
  }
  const hit = KNOWN_AAGUIDS[aaguid.toLowerCase()];
  return hit ? { name: hit.name, icon: "" } : { name: deviceFallback || "Unknown passkey provider", icon: "" };
}

// Minimal deterministic RFC 8949 CBOR decoder
function cborDecodeAt(bytes, startOffset = 0) {
  let offset = startOffset;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function readLen(addInfo) {
    if (addInfo < 24) return addInfo;
    if (addInfo === 24) return bytes[offset++];
    if (addInfo === 25) { const v = view.getUint16(offset, false); offset += 2; return v; }
    if (addInfo === 26) { const v = view.getUint32(offset, false); offset += 4; return v; }
    if (addInfo === 27) {
      const hi = view.getUint32(offset, false), lo = view.getUint32(offset + 4, false);
      offset += 8;
      return hi * 4294967296 + lo;
    }
    throw new Error("Unsupported CBOR length");
  }
  function decodeItem() {
    if (offset >= bytes.length) throw new Error("Unexpected end of CBOR");
    const initial = bytes[offset++];
    const major = initial >> 5;
    const addInfo = initial & 0x1f;
    if (major === 0) return readLen(addInfo);
    if (major === 1) return -1 - readLen(addInfo);
    if (major === 2) {
      const len = readLen(addInfo);
      const slice = bytes.slice(offset, offset + len);
      offset += len;
      return slice;
    }
    if (major === 3) {
      const len = readLen(addInfo);
      const str = new TextDecoder().decode(bytes.subarray(offset, offset + len));
      offset += len;
      return str;
    }
    if (major === 4) {
      const arr = [];
      if (addInfo === 31) {
        while (bytes[offset] !== 0xff) arr.push(decodeItem());
        offset++;
        return arr;
      }
      const len = readLen(addInfo);
      for (let i = 0; i < len; i++) arr.push(decodeItem());
      return arr;
    }
    if (major === 5) {
      const map = new Map();
      if (addInfo === 31) {
        while (bytes[offset] !== 0xff) {
          const k = decodeItem();
          map.set(k, decodeItem());
        }
        offset++;
        return map;
      }
      const len = readLen(addInfo);
      for (let i = 0; i < len; i++) {
        const k = decodeItem();
        map.set(k, decodeItem());
      }
      return map;
    }
    if (major === 6) {
      readLen(addInfo);
      return decodeItem();
    }
    if (major === 7) {
      if (addInfo === 20) return false;
      if (addInfo === 21) return true;
      if (addInfo === 22) return null;
      if (addInfo === 23) return undefined;
      if (addInfo === 24) { offset++; return undefined; }
      if (addInfo === 25) { offset += 2; return 0; }
      if (addInfo === 26) { const v = view.getFloat32(offset, false); offset += 4; return v; }
      if (addInfo === 27) { const v = view.getFloat64(offset, false); offset += 8; return v; }
    }
    throw new Error("Unsupported CBOR major type " + major);
  }
  const value = decodeItem();
  return { value, offset };
}

function derEcdsaToP1363(der, coordSize = 32) {
  if (der[0] !== 0x30) throw new Error("Invalid DER signature header");
  let pos = 2;
  if (der[1] & 0x80) pos = 2 + (der[1] & 0x7f);
  if (der[pos++] !== 0x02) throw new Error("Invalid DER integer r");
  const rLen = der[pos++];
  let r = der.subarray(pos, pos + rLen);
  pos += rLen;
  if (der[pos++] !== 0x02) throw new Error("Invalid DER integer s");
  const sLen = der[pos++];
  let s = der.subarray(pos, pos + sLen);
  while (r.length > coordSize && r[0] === 0) r = r.subarray(1);
  while (s.length > coordSize && s[0] === 0) s = s.subarray(1);
  if (r.length > coordSize || s.length > coordSize) throw new Error("Invalid ECDSA coordinate length");
  const out = new Uint8Array(coordSize * 2);
  out.set(r, coordSize - r.length);
  out.set(s, coordSize * 2 - s.length);
  return out;
}

async function importCosePublicKey(coseMap) {
  if (!(coseMap instanceof Map)) throw new Error("COSE key must be a CBOR map");
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  if (alg === -7 && kty === 2 && coseMap.get(-1) === 1) {
    const x = coseMap.get(-2), y = coseMap.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array)) throw new Error("Missing EC coordinates");
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: toB64Url(x), y: toB64Url(y) },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    return { alg, key };
  }
  if (alg === -257 && kty === 3) {
    const n = coseMap.get(-1), e = coseMap.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) throw new Error("Missing RSA modulus/exponent");
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: toB64Url(n), e: toB64Url(e) },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return { alg, key };
  }
  if (alg === -8 && kty === 1 && coseMap.get(-1) === 6) {
    const x = coseMap.get(-2);
    if (!(x instanceof Uint8Array)) throw new Error("Missing Ed25519 key bytes");
    const key = await crypto.subtle.importKey(
      "raw",
      x,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return { alg, key };
  }
  throw new Error("Unsupported COSE algorithm: " + alg);
}

function parseClientData(b64UrlStr, expectedType, expectedChallenge, expectedOrigin) {
  const bytes = fromB64Url(b64UrlStr);
  let obj;
  try { obj = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { throw new Error("Malformed clientDataJSON"); }
  if (!obj || obj.type !== expectedType) throw new Error("Unexpected WebAuthn ceremony type");
  if (obj.challenge !== expectedChallenge) throw new Error("Challenge mismatch");
  if (obj.origin !== expectedOrigin) throw new Error("Origin mismatch: " + obj.origin);
  return { bytes, obj };
}

function parseAuthDataHeader(authData) {
  if (!(authData instanceof Uint8Array) || authData.length < 37) throw new Error("Truncated authenticatorData");
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32];
  const counter = view.getUint32(33, false);
  return {
    rpIdHash,
    flags,
    up: Boolean(flags & 0x01),
    uv: Boolean(flags & 0x04),
    be: Boolean(flags & 0x08),
    bs: Boolean(flags & 0x10),
    at: Boolean(flags & 0x40),
    counter
  };
}

async function verifyPasskeyRegistration({ credential, expectedChallenge, expectedOrigin, expectedRpId, requireUserVerification, allowedAlgs }) {
  try {
    if (!credential || credential.type !== "public-key") {
      return { ok: false, error: "Invalid credential type" };
    }
    const resp = credential.response || {};
    if (!resp.clientDataJSON || !resp.attestationObject) {
      return { ok: false, error: "Missing attestationObject or clientDataJSON" };
    }
    parseClientData(resp.clientDataJSON, "webauthn.create", expectedChallenge, expectedOrigin);
    const attBytes = fromB64Url(resp.attestationObject);
    const att = cborDecodeAt(attBytes, 0).value;
    if (!(att instanceof Map)) return { ok: false, error: "Invalid attestationObject CBOR" };
    const authData = att.get("authData");
    const hdr = parseAuthDataHeader(authData);

    const expectedRpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(expectedRpId)));
    if (!bytesEqual(hdr.rpIdHash, expectedRpHash)) return { ok: false, error: "RP ID hash mismatch" };
    if (!hdr.up) return { ok: false, error: "User presence flag missing" };
    if (requireUserVerification && !hdr.uv) return { ok: false, error: "User verification required" };
    if (!hdr.at || authData.length < 55) return { ok: false, error: "Attested credential data missing" };

    const aaguid = formatUuid(authData.subarray(37, 53));
    const credIdLen = (authData[53] << 8) | authData[54];
    const credStart = 55;
    const credEnd = credStart + credIdLen;
    if (authData.length <= credEnd) return { ok: false, error: "Truncated credential ID" };
    const credIdBytes = authData.subarray(credStart, credEnd);
    const credId = toB64Url(credIdBytes);
    if (String(credential.id || "") !== credId) return { ok: false, error: "Credential ID mismatch" };
    if (credential.rawId && toB64Url(fromB64Url(credential.rawId)) !== credId) {
      return { ok: false, error: "Credential rawId mismatch" };
    }

    const coseSlice = authData.subarray(credEnd);
    const decodedCose = cborDecodeAt(coseSlice, 0);
    const coseMap = decodedCose.value;
    const cosePublicKeyBytes = coseSlice.subarray(0, decodedCose.offset);
    const alg = coseMap instanceof Map ? coseMap.get(3) : undefined;
    if (!allowedAlgs.includes(alg)) return { ok: false, error: "Disallowed COSE algorithm: " + alg };
    await importCosePublicKey(coseMap);

    return {
      ok: true,
      credId,
      aaguid,
      alg,
      cosePublicKeyB64Url: toB64Url(cosePublicKeyBytes),
      counter: hdr.counter,
      credentialDeviceType: hdr.be ? "multiDevice" : "singleDevice",
      credentialBackedUp: hdr.bs
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : "Registration verification failed" };
  }
}

async function verifyPasskeyAssertion({ credential, storedCred, expectedChallenge, expectedOrigin, expectedRpId, requireUserVerification }) {
  try {
    if (!credential || credential.type !== "public-key") {
      return { ok: false, error: "Invalid credential type" };
    }
    const credId = String(credential.id || "").trim();
    if (!credId || credId !== storedCred.id) {
      return { ok: false, error: "Credential ID mismatch" };
    }
    if (!credential.rawId || toB64Url(fromB64Url(credential.rawId)) !== storedCred.id) {
      return { ok: false, error: "Credential rawId mismatch" };
    }
    const resp = credential.response || {};
    if (!resp.clientDataJSON || !resp.authenticatorData || !resp.signature) {
      return { ok: false, error: "Missing WebAuthn assertion fields" };
    }
    if (resp.userHandle) {
      const uhB64 = toB64Url(fromB64Url(resp.userHandle));
      if (uhB64 && storedCred.passkeyUserId && uhB64 !== storedCred.passkeyUserId) {
        return { ok: false, error: "Passkey userHandle mismatch" };
      }
    }
    const { bytes: clientDataBytes } = parseClientData(resp.clientDataJSON, "webauthn.get", expectedChallenge, expectedOrigin);
    const authDataBytes = fromB64Url(resp.authenticatorData);
    const hdr = parseAuthDataHeader(authDataBytes);

    const expectedRpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(expectedRpId)));
    if (!bytesEqual(hdr.rpIdHash, expectedRpHash)) return { ok: false, error: "RP ID hash mismatch" };
    if (!hdr.up) return { ok: false, error: "User presence flag missing" };
    if (requireUserVerification && !hdr.uv) return { ok: false, error: "User verification required" };

    const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
    const signedData = new Uint8Array(authDataBytes.length + clientHash.length);
    signedData.set(authDataBytes, 0);
    signedData.set(clientHash, authDataBytes.length);

    const coseMap = cborDecodeAt(fromB64Url(storedCred.credentialPublicKey), 0).value;
    const { alg, key } = await importCosePublicKey(coseMap);
    const sigBytes = fromB64Url(resp.signature);

    let verified = false;
    if (alg === -7) {
      const p1363 = derEcdsaToP1363(sigBytes, 32);
      verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, p1363, signedData);
    } else if (alg === -257) {
      verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, signedData);
    } else if (alg === -8) {
      verified = await crypto.subtle.verify("Ed25519", key, sigBytes, signedData);
    }
    if (!verified) return { ok: false, error: "Invalid passkey signature" };

    const prevCounter = storedCred.counter || 0;
    if ((hdr.counter > 0 || prevCounter > 0) && hdr.counter <= prevCounter) {
      return { ok: false, error: "Passkey signature counter replay detected" };
    }
    return { ok: true, newCounter: hdr.counter };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : "Assertion verification failed" };
  }
}

async function ensurePasskeyUserId(env, user) {
  if (!user) return null;
  if (!isValidB64Url(user.passkeyUserId)) {
    user.passkeyUserId = toB64Url(crypto.getRandomValues(new Uint8Array(16)));
    await saveUser(env, user);
  }
  return user;
}
async function getLegacyUserPasskeyIds(env, uid) {
  const raw = await env.TRIPS.get("user_passkeys:" + uid);
  if (!raw) return [];
  try { const arr = JSON.parse(raw); return Array.isArray(arr) ? arr.filter(isValidB64Url) : []; } catch (e) { return []; }
}
async function getUserPasskeyIds(env, uid) {
  const prefix = "user_pk:" + uid + ":";
  const set = new Set(await getLegacyUserPasskeyIds(env, uid));
  let cursor;
  do {
    const listed = await env.TRIPS.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const k of listed.keys || []) {
      const id = k.name.slice(prefix.length);
      if (isValidB64Url(id)) set.add(id);
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
  return Array.from(set);
}
async function listUserPasskeys(env, uid) {
  const ids = await getUserPasskeyIds(env, uid);
  const out = [];
  let complete = true;
  for (const id of ids) {
    const [raw, revBefore] = await Promise.all([
      env.TRIPS.get("passkey:" + id),
      env.TRIPS.get("passkey_revoked_before:" + id)
    ]);
    if (!raw) {
      if (!revBefore) complete = false;
      continue;
    }
    let c = null;
    try { c = JSON.parse(raw); } catch (e) { c = null; }
    if (!c || c.uid !== uid || !isValidB64Url(c.id)) {
      complete = false;
      continue;
    }
    if (revBefore && (c.registeredAt || 0) <= Number(revBefore)) continue;
    const [usage, nameObj] = await Promise.all([
      getPasskeyUsage(env, id).catch(() => null),
      getPasskeyName(env, id).catch(() => null)
    ]);
    out.push({
      ...c,
      ...(usage || {}),
      ...(nameObj && nameObj.name ? { name: nameObj.name } : {})
    });
  }
  return { creds: out, complete };
}
function toPublicPasskeySummary(c) {
  return {
    id: c.id,
    name: c.name || "Passkey",
    aaguid: c.aaguid || "00000000-0000-0000-0000-000000000000",
    providerIcon: c.providerIcon || "",
    credentialDeviceType: c.credentialDeviceType || "multiDevice",
    credentialBackedUp: Boolean(c.credentialBackedUp),
    transports: Array.isArray(c.transports) ? c.transports : [],
    registeredAt: c.registeredAt || 0,
    lastUsedAt: c.lastUsedAt || null
  };
}

async function authGuard(request, env) {
  const session = await resolveSession(request, env);
  if (session) {
    request.session = session;
    return null;
  }
  const stored = await env.TRIPS.get("auth");
  if (!stored) return json({ error: "setup required - create your password first" }, 401);
  return json({ error: "unauthorized" }, 401);
}

async function listUserAgentKeys(env, uid, includeHash = false) {
  const prefix = "user_agent_tok:" + uid + ":";
  const revBeforeRaw = await env.TRIPS.get("agent_tok_revoked_before:" + uid);
  const revBefore = Number(revBeforeRaw) || 0;
  const out = [];
  let cursor;
  do {
    const listed = await env.TRIPS.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const k of listed.keys || []) {
      const raw = await env.TRIPS.get(k.name);
      if (!raw) continue;
      try {
        const m = JSON.parse(raw);
        if (m && m.id && m.uid === uid && (m.createdAt || 0) > revBefore) {
          out.push(includeHash
            ? { id: m.id, name: m.name || "Agent", mask: m.mask || "", createdAt: m.createdAt || 0, tokenHash: m.tokenHash || "" }
            : { id: m.id, name: m.name || "Agent", mask: m.mask || "", createdAt: m.createdAt || 0 });
        }
      } catch (e) {}
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
  // Include legacy single-key fallback if present so existing integrations keep visibility & revocation.
  const userKey = await env.TRIPS.get("user:" + uid + ":agent_key");
  const legacyKey = userKey || (uid === "usr_admin" ? (await env.TRIPS.get("agent_api_key")) : null);
  if (legacyKey) {
    out.push({
      id: "legacy",
      name: "Legacy Agent Key",
      mask: legacyKey.slice(0, 11) + "..." + legacyKey.slice(-4),
      createdAt: 0
    });
  }
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}
async function cleanupRevokedUserAgentKeys(env, uid, cutoffTs, keepTid = "", maxOps = 15) {
  const prefix = "user_agent_tok:" + uid + ":";
  let ops = 0;
  let cursor;
  do {
    const listed = await env.TRIPS.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const k of listed.keys || []) {
      if (ops >= maxOps) return;
      const raw = await env.TRIPS.get(k.name);
      ops++;
      if (!raw) continue;
      try {
        const m = JSON.parse(raw);
        if (m && m.id && m.id !== keepTid && (m.createdAt || 0) <= cutoffTs) {
          if (m.tokenHash) { await env.TRIPS.delete("agent_tok_hash:" + m.tokenHash); ops++; }
          await env.TRIPS.delete(k.name); ops++;
        }
      } catch (e) {}
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
}
async function revokeLegacyAgentKeys(env, uid) {
  const oldKey = await env.TRIPS.get("user:" + uid + ":agent_key");
  if (oldKey) {
    // Delete token lookup record BEFORE removing pointer so transient delete errors remain retryable.
    await env.TRIPS.delete("agent_token:" + oldKey);
    await env.TRIPS.delete("user:" + uid + ":agent_key");
  }
  if (uid === "usr_admin") {
    const legacyKey = await env.TRIPS.get("agent_api_key");
    if (legacyKey) await env.TRIPS.delete("agent_token:" + legacyKey);
    await env.TRIPS.delete("agent_api_key");
  }
}

async function agentAuthGuard(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  const storedAgentKey = await env.TRIPS.get("agent_api_key");

  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    // 1. Check multi-token hashed bearer index + per-token and per-user revocation watermarks
    const tokenHash = await sha256(token);
    const hashRaw = await env.TRIPS.get("agent_tok_hash:" + tokenHash);
    if (hashRaw) {
      let sess = null;
      try { sess = JSON.parse(hashRaw); } catch (e) { sess = null; }
      if (sess && sess.tid) {
        if (sess.revoked) {
          return json({ error: "Unauthorized: Agent API token has been revoked" }, 401);
        }
        const [tokRev, userRevBefore] = await Promise.all([
          env.TRIPS.get("agent_tok_revoked:" + sess.tid),
          sess.uid ? env.TRIPS.get("agent_tok_revoked_before:" + sess.uid) : Promise.resolve(null)
        ]);
        if (tokRev || (userRevBefore && (sess.createdAt || 0) <= Number(userRevBefore))) {
          return json({ error: "Unauthorized: Agent API token has been revoked" }, 401);
        }
        request.session = sess;
        return null;
      }
    }
    // 2. Fallback to legacy user-scoped plaintext agent_token
    const tokenSessionRaw = await env.TRIPS.get("agent_token:" + token);
    if (tokenSessionRaw) {
      try {
        const sess = JSON.parse(tokenSessionRaw);
        request.session = sess;
        return null;
      } catch(e) {}
    }
    // 3. Fallback to legacy instance-wide agent key (maps to usr_admin)
    if (storedAgentKey && token === storedAgentKey) {
      request.session = { uid: "usr_admin", role: "admin", email: (await env.TRIPS.get("auth_email")) || "admin@local" };
      return null;
    }
  }

  // Developer / admin session fallback (X-Auth or tk cookie)
  const session = await resolveSession(request, env);
  if (session) {
    request.session = session;
    return null;
  }

  const storedAuth = await env.TRIPS.get("auth");
  if (!storedAgentKey && !storedAuth) {
    return json({ error: "Setup required - configure instance first" }, 401);
  }
  return json({ error: "Unauthorized: Invalid or missing Agent API Bearer token" }, 401);
}

function json(obj, status) { return new Response(JSON.stringify(obj), { status: status || 200, headers: { "Content-Type": "application/json" } }); }
function cors(res) {
  const h = new Headers(res.headers);
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  h.set("Access-Control-Allow-Headers", "Content-Type, X-Auth, Authorization");
  h.set("Access-Control-Expose-Headers", "X-888travel-Version, ETag");
  if (!h.has("X-888travel-Version")) h.set("X-888travel-Version", API_VERSION);
  return new Response(res.body, { status: res.status, headers: h });
}



const LLMS_TXT = `# 888漫步旅遊 · 888travel

> Single-tenant, privacy-first personal travel hub with multi-language itinerary planning, live calendar subscriptions, Google Places verification, Taiwan Tourism Open Data integration, contingency fallback management, and a dedicated RESTful Agent API.

## ⚠️ MANDATORY: Re-Fetch Latest Docs & Check Version Before Calling
**Never rely on stale cached \`/llms.txt\`, \`/llms-full.txt\`, or \`/skill.md\` from memory or past sessions:**
1. At the start of every new session or workflow, call \`GET /api/v1/status\` (or check header \`X-888travel-Version\` / \`ETag\` on any response).
2. Compare live \`version\` (currently \`${API_VERSION}\`) and \`capabilities\` against your cached copy.
3. If \`version\` or \`capabilities\` differs—or if you have not fetched in the current session—**immediately re-fetch** [/llms.txt](https://travel.david888.com/llms.txt), [/skill.md](https://travel.david888.com/skill.md), and [/llms-full.txt](https://travel.david888.com/llms-full.txt) (append \`?v=<version>\` or send \`Cache-Control: no-cache\` to bypass cache) before calling other endpoints.

## Overview
888travel is a personal travel command center designed to run serverlessly on Cloudflare Workers and Cloudflare KV. It aggregates bookings from Google Calendar, Gmail, and manual user inputs into a unified, chronological timeline.

This instance provides a comprehensive RESTful API (\`/api/v1\`) designed specifically for external AI agents (Claude Code, Antigravity, Cursor, OpenAI Agents, LangChain) to plan, query, update, and manage trips, granular itinerary items, verified places, fallback plans, wishlist radar, backups, and live synchronization.

## Machine-Readable Documents
- [/skill.md](https://travel.david888.com/skill.md): Canonical Agent Skill specification with tool definitions and instructions.
- [/llms-full.txt](https://travel.david888.com/llms-full.txt): Comprehensive API documentation, full JSON schemas, and usage examples.

## Key Capabilities & Rules
1. **Full Trips CRUD**: Create, read, update, and delete multi-day travel itineraries (\`GET\`, \`POST\`, \`PUT\`, \`DELETE /api/v1/trips\`), including \`timezone\`, \`homeTimezone\` (dual-clock comparison), \`currency\`, \`travelers\`, and \`budget\`.
2. **Granular Segment Planning**: Append, edit, or remove itinerary segments individually or in high-performance batches (\`POST\`, \`PUT\`, \`DELETE /api/v1/trips/:id/segments\`).
3. **8 Standard Categories**:
   - \`flight\` ✈️: Airline flights, layovers, and airport terminals.
   - \`hotel\` 🏨: Accommodations, hotels, ryokans, resorts, and Airbnbs.
   - \`restaurant\` 🍽️: Dining reservations, culinary spots, and cafes.
   - \`rail\` 🚆: Trains, Shinkansen, high-speed rail, metro, and scenic rail.
   - \`car\` 🚗: Rental cars and vehicle hire pick-up and drop-off.
   - \`ride\` 🚕: Taxis, airport transfers, and private chauffeurs.
   - \`hike\` 🥾: Hiking trails, mountaineering routes, GPX tracks, and trail videos (\`videoUrl\`).
   - \`other\` 📍: Attractions, museums, tickets/passes, activities, and meetings.
4. **Multi-Day Parallel Routes & Unlimited Per-Day Switching (\`route\` + \`trip.dayRoutes\` + \`trip.activeRoute\`) — NOT just single-slot backups!**:
   - Create unlimited whole-day or scenario routes on \`segment.route\`: \`"sunny"\`, \`"rain"\`, \`"plan_a"\`, \`"plan_b"\`, \`"plan_c"\`, \`"backup"\`, or **any custom string** (e.g. \`"雨天休館第3案"\`, \`"停飛延泊備案"\`). Leave \`route: ""\` on shared core logistics (flights, rail, hotels) so they stay visible on every route.
   - Switch ANY individual day independently via \`trip.dayRoutes\` (e.g. \`{ "2026-10-16": "雨天休館第3案", "2026-10-17": "停飛延泊備案" }\` — D1 stays \`sunny\`, D2 uses variant 3, D3 extends trip \`end\` and uses flight-delay route!), while \`trip.activeRoute\` sets the trip-wide default for other days.
5. **Single-Slot Contingency (\`fallback\`), OR Candidates (\`spots[]\`) & Unscheduled Pocket (\`unscheduled\`)**:
   - For a single stop with queues/closures, attach \`fallback\` (1-click \`swap-fallback\`) or up to 20 candidate pins in \`spots[]\` (e.g. lunch "3-choice").
   - Set \`unscheduled: true\` on inspiration/backup items without a fixed date/day to keep them in **"📌 未定行程口袋"** without forcing them onto Day 1.
6. **Google Places & Taiwan Tourism Open Data Discovery**: Search verified global venues (\`POST /api/v1/places/search\`, \`POST /api/v1/places/details\`), plus on-demand live Taiwan Tourism Administration Open Data attractions, trails, latest activities, and open-licensed photos (\`GET /api/v1/taiwan/travel\`, \`GET /api/v1/taiwan/travel/detail\`, \`GET /api/v1/taiwan/photo\`).
7. **Wishlist Radar & Airfare Tracking**: Maintain future destinations, target budgets, and travel months (\`GET\`, \`POST\`, \`DELETE /api/v1/wishes\`).
8. **On-Demand Sync Trigger**: Programmatically trigger Google Calendar & Gmail synchronization passes (\`POST /api/v1/sync\`).
9. **Cloud Snapshots & Export**: Inspect automatic KV backup snapshots and download full data exports (\`GET /api/v1/backups\`, \`GET /api/v1/export\`).
10. **In-App AI Copilot Chat**: Query 888travel's internal AI travel assistant with active trip context to generate structured proposal cards (\`POST /api/v1/copilot/chat\`).
11. **Manual Invariant Protection**: All items created via the Agent API are stamped with \`source: "manual"\`. They will NEVER be overwritten or deleted by automated background calendar or email synchronization.
12. **Instance Health & Status**: Inspect instance health, version, trip counts, and active integration flags (\`GET /api/v1/status\`).
13. **KV Travel File Vault & GPX Parser**: Upload, download, preview, and stream tickets/passes (\`kind: "ticket"|"pass"\`, optional \`shareable\`), PDFs, screenshots, videos (\`video/mp4|mov|webm\`), audio recordings (\`audio/m4a|mp3|wav\`), Markdown/DOCX docs, and GPX trails with Effort Point (\`EP\`) & Speed Index (\`EP/H\`) (\`GET\`/\`POST\`/\`DELETE /api/v1/files\`, \`POST /api/v1/gpx/parse\`).
14. **Multimodal & Document Smart Ingestion**: Extract structured itinerary items, confirmation codes, restaurant menus, and bookmarks from flight/booking screenshots, PDFs, Markdown, DOCX, or public blog/guide URLs (\`POST /api/v1/ingest\`).
15. **Reference Links, Trail Videos, Pre-Orders & Field Logs**: Manage traveler links (\`POST\`/\`DELETE /api/v1/trips/:id/links\`), attach YouTube/video trail links (\`videoUrl\`), record post-visit lessons/avoid notes with voice/video media (\`POST\`/\`DELETE /api/v1/trips/:id/logs\`), pre-select restaurant dishes (\`PUT /api/v1/trips/:id/segments/:sid/menu\`), and export Markdown (\`GET /api/v1/trips/:id/export\`).
16. **Deadlines Radar & Document Expiry**: Track lottery dates, free-cancel cutoffs, payment dues, check-in openings, and entry permits via \`deadlines[]\` on Trip & Segment plus personal passport/driver license/insurance expiry via \`/api/v1/documents\` (alerts <6-month passport validity on international trips and feeds \`/cal.ics\`).
17. **Travelers, Local Currency FX, Cash-Only Reminder & Daily/Trip Rollups**: Set \`trip.travelers\` & local \`trip.currency\`, plus \`segment.cost\` (\`amount\`, \`perPerson\`, \`pax\`, \`currency\`, \`paymentMethod: "cash_only"|"card"|"mobile"|"transfer"|"any"\`) for route-aware per-day subtotals (\`costSummary.days\`), per-person splits, whole-trip rollups with automatic TWD conversion, and \`💵 Cash Only\` local-cash reminders (even when \`amount\` is 0).
18. **Feasibility Validation & Template Cloning**: Run \`POST /api/v1/trips/:id/validate\` to detect time overlaps (excluding multi-day hotel spans), hotel window conflicts, GPX sunset darkness risk, tight transfers, doc expiry, and optional Google Places opening-hours conflicts; clone any completed trip into a clean undecided draft via \`POST /api/v1/trips/:id/clone-template\`.
19. **Read-Only Companion Share Privacy, TTL & Offline Bundles**: Configure \`hideSensitive\` (hides cost/confirmation codes/ticket files while preserving \`💵 Cash Only\` reminders) and \`expiresDays\`/\`expiresAt\` (HTTP 410 after expiry) or revoke via \`POST /api/v1/trips/:id/share\`; both Web App and \`/t/:token\` support 1-click offline package caching (\`sw.js\`).
20. **Smart Role-Aware Packing Checklist (Proactively Ask First!)**: Manage per-trip packing lists (\`trip.packing[]\`) via \`GET\`/\`PUT /api/v1/trips/:id/packing\`. Built-in categories cover \`intl\`, \`women\` (feminine care, ≦100ml skincare/makeup), \`drive\` (car rental license/IDP, physical card, car mount/charger), \`ski\` (goggles, waterproof gloves, pads, thermal layers, hand warmers), \`hike\`, \`beach\`, \`family\`, \`baby\`, \`senior\` (extra chronic Rx meds, cane/knee support), and \`work\`. **ALWAYS proactively ask the user how many travelers, their roles/identities/genders/ages (e.g., women, kids, infants, seniors), and special activities (car rental, skiing, hiking, beach)** before populating \`packing[]\` and setting \`trip.travelers\`.
21. **Google Maps Navigation & Route URL Normalization**: Always supply \`query=<name_or_address>\` alongside \`query_place_id\` on \`/maps/search/?api=1\`; server & UI automatically repair omitted \`query=\` on read/write/share and convert \`"Origin → Destination"\` legs into \`/maps/dir/?api=1&origin=...&destination=...\` links.

## Web App & Share Page Built-in Features (Frontend + \`/t/:token\`)
Before assuming a capability is missing from 888travel, note that the PWA (\`/app\`) and Read-Only Share Page (\`/t/:token\`) ALREADY include:
- **Weather & Rain Auto-Switch**: Live Open-Meteo hourly weather forecasts per day with automatic heavy-rain detection and 1-click switch to the day's rain route (\`dayRoutes\`).
- **Focus Mode & Today Live Mode**: Dedicated \`/app/trip/:id\` Focus view for single-trip focus (even with 20+ trips), \`/app/today\` live departure mode with \`done\`/\`skipped\` status, non-destructive \`+15m/+30m\` delay shift, and instant ticket/QR preview.
- **Dual-Timezone Live Clock, Auto TWD Conversion & Tip Etiquette**: Side-by-side home vs destination real-time clocks, live exchange rate converter, automatic foreign-to-TWD conversion on trip/day/cash totals, and destination-specific tipping culture reminders.
- **GPX Analytics & Waiter Mode**: Interactive elevation profile, DIN 33466 hiking estimate, Effort Point (\`EP\` / \`EP/H\`), plus a high-contrast Waiter Mode display for pre-ordered restaurant dishes.
- **Read-Only Interactive Timeline & Offline Cache**: \`/t/:token\` renders a chronological Alternating Timeline with live weather, real-time clocks, privacy masking (\`hideSensitive\`), and a \`📥 離線打包\` offline cache button for signal-free mountain areas.

## Quick API Reference

### Base URL & Authentication
- Base URL: \`https://<your-instance-domain>/api/v1\`
- Header: \`Authorization: Bearer rr_agent_<your-token>\`
- Content-Type: \`application/json\` (or \`multipart/form-data\` for file uploads)

### Endpoints Index
- \`GET /api/v1/status\`: **Call before every workflow** — instance health, \`version\`, \`capabilities\`, \`upcomingDeadlinesCount\`, \`docs\` URLs, and integrations.
- \`GET /api/v1/deadlines\`, \`POST /api/v1/deadlines\`: Query upcoming/overdue deadlines across all trips, unpaid cost due dates, and traveler documents (\`?days=30\`); append deadline items.
- \`PATCH /api/v1/deadlines/:did\`, \`DELETE /api/v1/deadlines/:did\`: Toggle deadline completion (\`done\`), edit, or remove a deadline.
- \`GET /api/v1/documents\`, \`PUT /api/v1/documents\`: Manage traveler passports, driver licenses, IDPs, and insurance expiry dates.
- \`GET /api/v1/trips\`: List all trips with summary metrics, \`travelers\`, \`budget\`, \`costSummary\` (daily + trip + cash-only rollups), \`activeRoute\`, \`dayRoutes\`, \`deadlines\`, \`packing\`, links, attachments, logs, and segments.
- \`POST /api/v1/trips\`: Create a new trip with destination, dates, \`activeRoute\`, \`dayRoutes\`, \`deadlines\`, \`packing\`, \`timezone\`, \`homeTimezone\`, \`currency\`, \`travelers\`, \`budget\`, notes, and optional initial segments.
- \`GET /api/v1/trips/:id\`: Retrieve single trip details and \`costSummary\` by ID.
- \`PUT /api/v1/trips/:id\`: Update trip destination, dates (e.g. extend \`end\` on flight delay), \`activeRoute\`, \`dayRoutes\` (per-day route map, merges keys; \`null\` clears), \`deadlines\`, \`packing\`, \`timezone\`, \`homeTimezone\`, \`currency\`, \`travelers\`, \`budget\`, photo, links, attachments, logs, or notes.
- \`POST /api/v1/trips/:id/set-dates\`: Lock departure date on an undated draft trip and map relative \`day\` segments + \`dayRoutes\` to calendar dates (keeps \`unscheduled\` items in pocket).
- \`POST /api/v1/trips/:id/validate\`: Check itinerary feasibility (overlaps, hotel window conflicts, GPX sunset darkness risk, tight transfers, doc expiry, optional \`checkPlaces: true\`).
- \`GET /api/v1/trips/:id/packing\`, \`PUT /api/v1/trips/:id/packing\`: Read or update trip packing checklist items.
- \`POST /api/v1/trips/:id/clone-template\`: Clone a trip into a clean undecided draft template (preserves \`route\` alternatives & packing, clears dates/confirmations/costs).
- \`POST /api/v1/trips/:id/share\`: Generate, update privacy/expiry (\`hideSensitive\`, \`expiresDays\`, \`expiresAt\`), or \`revoke: true\` a read-only share link (\`/t/:token\`).
- \`DELETE /api/v1/trips/:id\`: Delete a trip and its itinerary.
- \`GET /api/v1/trips/:id/export\`: Export a single trip as Markdown (\`?format=markdown\`) or JSON (\`?format=json\`).
- \`POST /api/v1/trips/:id/links\`: Add or update a traveler reference link bookmark on a trip.
- \`DELETE /api/v1/trips/:id/links/:lid\`: Remove a reference link bookmark from a trip.
- \`POST /api/v1/trips/:id/logs\`: Add or update a trip/segment field log (\`avoid\`, \`tip\`, \`highlight\`, optional text & \`media[]\` audio/video/image).
- \`DELETE /api/v1/trips/:id/logs/:lid\`: Remove a field log entry from a trip.
- \`POST /api/v1/trips/:id/segments\`: Append single segment or batch array of segments (with optional unlimited \`route\`, \`unscheduled\`, \`spots\`, \`fallback\`, \`gpx\`, \`videoUrl\`, \`menu\`, \`cost\`, \`deadlines\`, \`liveStatus\`, \`actualAt\`, \`attachments\`).
- \`PUT /api/v1/trips/:id/segments/:sid\`: Update an existing segment (including \`route\`, \`unscheduled\`, \`spots\`, \`fallback\`, \`cost\`, \`deadlines\`, \`liveStatus\`, \`actualAt\`, dates).
- \`DELETE /api/v1/trips/:id/segments/:sid\`: Delete an itinerary segment with automatic tombstoning.
- \`POST /api/v1/trips/:id/segments/:sid/swap-fallback\`: 1-Click swap primary plan with its backup fallback plan.
- \`PUT /api/v1/trips/:id/segments/:sid/menu\`: Set or update restaurant menu items and pre-ordered quantities/diners.
- \`GET /api/v1/files\`: List files in user's KV File Vault (optional \`?tripId=\`).
- \`POST /api/v1/files\`: Upload a file (ticket/pass, video, audio, PDF, image, Markdown, DOCX, GPX) via \`multipart/form-data\` or JSON (\`contentBase64\`/\`text\`), optionally setting \`shareable\` and attaching to \`tripId\`/\`sid\`.
- \`GET /api/v1/files/:fid\`: Download or inline-stream a stored file (\`?download=1\` forces attachment download).
- \`DELETE /api/v1/files/:fid\`: Delete a file from KV and unlink from trips/segments.
- \`POST /api/v1/gpx/parse\`: Parse GPX XML on the server into distance/elevation/DIN 33466 duration/splits plus Effort Point (\`ep\`) & Speed Index (\`epPerHour\`) (\`apply=true\` creates a \`hike\` segment).
- \`POST /api/v1/ingest\`: Multimodal & document ingestion for flight screenshots, PDFs, Markdown, DOCX, URLs, GPX, and restaurant menus.
- \`POST /api/v1/places/search\`: Search Google Places for verified venues, ratings, reviews, open status.
- \`POST /api/v1/places/details\`: Fetch details for a specific Google Place ID.
- \`GET /api/v1/taiwan/travel\`: Query live Taiwan Tourism Open Data (\`?type=Attraction|Activity|Trail|Bicycle|Restaurant|Hotel&q=&sort=id&dir=descending\`).
- \`GET /api/v1/taiwan/travel/detail\`: Fetch structured JSON details + open-licensed images for a Taiwan spot (\`?id=attraction_...\`).
- \`GET /api/v1/taiwan/photo\`: Search Taiwan Tourism open-licensed landscape photos (\`?q=\`).
- \`GET /api/v1/wishes\`: List all wishlist travel radar items.
- \`POST /api/v1/wishes\`: Add or update a wishlist radar item.
- \`DELETE /api/v1/wishes/:id\`: Delete a wishlist radar item.
- \`POST /api/v1/sync\`: Trigger on-demand sync of Google Calendar and Gmail.
- \`GET /api/v1/backups\`: List automated weekly and pre-restore cloud snapshot backups.
- \`GET /api/v1/export\`: Export complete instance JSON data backup.
- \`POST /api/v1/copilot/chat\`: Chat with the in-app AI travel copilot with active trip context.

## Getting Started for Agents
1. Have the user generate an Agent API Key in the web app under Settings -> AI Agent Integration.
2. **Always** call \`GET /api/v1/status\` before each run to check \`version\`, \`X-888travel-Version\`, and \`capabilities\`.
3. If \`status.version\` or \`status.capabilities\` changed since your last read (or on a new session), immediately re-fetch [/llms.txt](https://travel.david888.com/llms.txt), [/skill.md](https://travel.david888.com/skill.md), and [/llms-full.txt](https://travel.david888.com/llms-full.txt) before taking action.
`;

const LLMS_FULL_TXT = `# 888漫步旅遊 · 888travel - Full LLM & API Reference

> Machine-readable specification and guide for AI Agents, autonomous planners, and automation systems integrating with 888travel.
> **⚠️ MANDATORY AGENT RULE**: Before every invocation/workflow, call \`GET /api/v1/status\` and verify \`version\` (\`${API_VERSION}\`) + \`capabilities\`. Re-fetch \`/llms.txt\`, \`/skill.md\`, and \`/llms-full.txt\` whenever \`version\` changes or a new session starts.

---

## 1. System Architecture & Invariants

888travel is a privacy-first, single-tenant personal travel hub. All data is persisted in Cloudflare KV as a unified store.

### The Invariant Rules
1. **Manual Invariant**: Any segment created or updated via the Agent API is assigned \`source: "manual"\`. The background sync engine (which periodically scans Google Calendar and Gmail) will **NEVER** overwrite, modify, or delete manual plans.
2. **Category Fidelity**: Categories must strictly match one of the 8 supported values:
   - \`flight\` ✈️: Flight bookings, airport codes, flight numbers, terminals.
   - \`hotel\` 🏨: Accommodations, hotels, ryokans, villas, Airbnbs.
   - \`restaurant\` 🍽️: Dining, restaurants, cafes, food stalls, ramen shops, izakayas.
   - \`rail\` 🚆: Trains, high-speed rail (Shinkansen, TGV, ICE), subways, scenic railways.
   - \`car\` 🚗: Rental cars, car hire pick-up and drop-off.
   - \`ride\` 🚕: Taxi, airport pick-up, Uber, private chauffeur.
   - \`hike\` 🥾: Hiking trails, mountaineering routes, and GPX tracks.
   - \`other\` 📍: Sightseeing attractions, theme parks, museum entries, appointments.
3. **Multi-Day Parallel Routes, Per-Day Switching & Single-Slot Backups**:
   - **Full-Day / Scenario Routes (\`segment.route\` + \`trip.dayRoutes\` + \`trip.activeRoute\`)**: Plans support **unlimited parallel routes** per day or per trip (e.g., \`"sunny"\`, \`"rain"\`, \`"plan_a"\`, \`"plan_b"\`, \`"plan_c"\`, \`"backup"\`, or custom strings like \`"雨天休館第3案"\`, \`"停飛延泊備案"\`). Items with \`route: ""\` are shared core items visible across every route. Use \`trip.dayRoutes\` (\`{ "2026-10-16": "雨天休館第3案", "2026-10-17": "停飛延泊備案" }\`) to switch individual days independently without affecting D1 or D3!
   - **Single-Slot Fallback (\`segment.fallback\`) & OR Spots (\`spots[]\`)**: For a single venue alternative, attach \`fallback\` (1-click \`/swap-fallback\`) or up to 20 candidate navigation pins in \`spots[]\`.
4. **Data Layer Purity**: Never localize data literals (e.g. store \`"flight"\`, not \`"航班"\`). UI and markdown formatters handle display localization.

---

## 2. Authentication

External agents authenticate using an HTTP Bearer token in the \`Authorization\` header:

\`\`\`http
Authorization: Bearer rr_agent_<token>
Content-Type: application/json
\`\`\`

Agent keys are generated in the 888travel Web App (Settings -> AI Agent Integration). Tokens are prefixed with \`rr_agent_\` and can be regenerated or revoked at any time.

---

## 3. Data Schemas

### Trip Schema
\`\`\`json
{
  "id": "t_202610_tokyo",             // string (unique ID; auto-assigned if omitted)
  "from": "TPE",                      // string (origin airport IATA or city name)
  "to": "NRT",                        // string (destination airport IATA or city name)
  "start": "2026-10-15",              // string (YYYY-MM-DD, or "" if dateUndecided=true)
  "end": "2026-10-20",                // string (YYYY-MM-DD, or "" if dateUndecided=true)
  "dateUndecided": false,             // boolean (true for undated multi-day draft versions)
  "days": 6,                          // number (trip duration in days; required >=1 when undated)
  "versionTag": "6-Day Draft",        // string (optional version label, e.g. "2天版", "3天版")
  "activeRoute": "sunny",             // string (optional global default route key, "" = show all unless overridden per day)
  "dayRoutes": {                      // object (optional per-day route overrides; key: YYYY-MM-DD or "D1"/"D2")
    "2026-10-16": "雨天休館第3案",
    "2026-10-17": "停飛延泊備案"
  },
  "label": "Tokyo Autumn Voyage",     // string (human-friendly trip title)
  "notes": "Flight booked via BR198", // string (free-text trip notes)
  "timezone": "Asia/Tokyo",           // string (IANA timezone, e.g. "Asia/Tokyo")
  "homeTimezone": "Asia/Taipei",      // string (optional home TZ for dual-clock display)
  "currency": "JPY",                  // string (optional ISO currency code for FX rates & budget)
  "travelers": 4,                     // number (optional party headcount >= 1; drives per-person budget splits)
  "budget": 180000,                   // number (optional total budget ceiling in trip.currency)
  "photo": "https://example.com/p.jpg", // string (optional custom banner photo URL)
  "links": [],                        // TripLink[] (optional reference bookmarks & friend recommendations)
  "attachments": [],                  // AttachmentRef[] (optional tickets/passes/docs stored in KV Vault)
  "logs": [],                         // FieldLog[] (optional field notes, avoid lessons, audio/video recordings)
  "deadlines": [                      // DeadlineItem[] (optional trip-level lottery/cancel/apply/custom deadlines)
    { "did": "dl_1", "type": "lottery", "at": "2026-01-10", "note": "Mianyue permit lottery", "done": false }
  ],
  "packing": [                        // PackingItem[] (optional collapsible checklist items)
    { "id": "pk_1", "name": "Headlamp", "category": "hike", "checked": true }
  ],
  "shareOpts": {                      // object (read-only /t/:token privacy & expiration settings)
    "hideSensitive": false,           // boolean (masks amounts, conf, and ticket/pass files; keeps cash-only reminders)
    "expiresAt": "2026-10-25T00:00:00.000Z" // string | null (ISO-8601 expiry; returns HTTP 410 after expiry)
  },
  "segments": [],                     // Segment[] (itinerary plans)
  "updatedAt": 1729000000000          // number (epoch timestamp ms)
}
\`\`\`

### Segment Schema
\`\`\`json
{
  "sid": "s_123456",                  // string (unique segment ID; auto-assigned if omitted)
  "type": "restaurant",               // string ("flight"|"hotel"|"restaurant"|"car"|"ride"|"rail"|"hike"|"other")
  "name": "Ichiran Ramen Shibuya",    // string (plan title / business name)
  "address": "1-22-7 Jinnan, Shibuya",// string (optional formatted address or location)
  "note": "18:00 Dinner reservation", // string (optional notes, times, seat info)
  "start": "2026-10-15T18:00",        // string (YYYY-MM-DD or YYYY-MM-DDTHH:mm; "" when undated/unscheduled)
  "end": "2026-10-15T19:30",          // string (optional YYYY-MM-DD or YYYY-MM-DDTHH:mm)
  "day": 1,                           // number (optional 1-indexed day for undated drafts)
  "endDay": 1,                        // number (optional relative end day for multi-day stays)
  "startTime": "18:00",               // string (optional HH:mm for undated drafts)
  "endTime": "19:30",                 // string (optional HH:mm for undated drafts)
  "unscheduled": false,               // boolean (true puts segment in "📌 未定行程口袋" without assigning a day/date)
  "route": "sunny",                   // string (unlimited route tag: "sunny"|"rain"|"plan_a"|"plan_b"|"plan_c"|"backup"|custom; "" = shared core)
  "conf": "RES-889900",               // string (optional confirmation / booking reference)
  "videoUrl": "https://youtu.be/...", // string (optional YouTube or trail/route video URL)
  "source": "manual",                 // string (always "manual" for agent items)
  "rating": 4.5,                      // number (optional Google rating, 1.0 - 5.0)
  "userRatingsTotal": 2450,           // number (optional total review count)
  "openNow": true,                    // boolean (optional current open status)
  "mapsUrl": "https://www.google.com/maps/search/?api=1&query=Ichiran+Shibuya&query_place_id=ChIJN1t_tDeuEmsRUsoyG83frY4", // string (optional Google Maps link; /maps/search/?api=1 MUST include query= even when query_place_id is set; server auto-repairs omitted query= & converts "Origin → Destination" addresses to /maps/dir/)
  "placeId": "ChIJN1t_tDeuEmsRUsoyG83frY4",      // string (optional Google Place ID)
  "spots": [                          // SpotPin[] (optional multiple navigation pins / OR candidate spots)
    {
      "name": "Ippudo Ramen",         // string (spot/candidate label, e.g. "一麵堂")
      "address": "Shibuya, Tokyo",    // string (optional address; auto-builds Maps query if omitted)
      "mapsUrl": "https://www.google.com/maps/search/?api=1&query=Ippudo+Ramen+Shibuya", // string (optional direct Google Maps link; always include query= when using query_place_id)
      "note": "Air-conditioned, option A" // string (optional short note)
    }
  ],
  "cost": {                           // object (optional segment budget, headcount, cash-only reminder & payment status)
    "amount": 12000,                  // total amount; auto-computed as perPerson * pax if omitted when perPerson is set
    "perPerson": 3000,                // optional per-person budget/ticket price
    "pax": 4,                         // optional headcount >= 1
    "paymentMethod": "cash_only",     // optional "any" | "cash_only" | "card" | "mobile" | "transfer" (cash_only can be saved with amount=0)
    "paidAmount": 4000,
    "currency": "JPY",
    "status": "deposit",              // "unpaid" | "deposit" | "paid" | "refunded"
    "dueDate": "2026-10-01",          // optional YYYY-MM-DD (unpaid balance auto-feeds /api/v1/deadlines)
    "note": "Balance at check-in"
  },
  "deadlines": [                      // DeadlineItem[] (optional segment deadlines: cancel/payment/lottery/checkin/apply)
    { "did": "dl_s1", "type": "cancel", "at": "2026-10-12", "note": "Free cancel cutoff", "done": false }
  ],
  "liveStatus": "",                   // string ("" | "done" | "skipped" for /app/today field tracking)
  "actualAt": "",                     // string (optional HH:mm actual arrival/completion time)
  "attachments": [],                  // AttachmentRef[] (optional tickets, passes, PDFs, trail videos)
  "menu": {                           // object (optional restaurant dishes & pre-order items)
    "currency": "JPY",
    "items": [{ "name": "Tonkotsu Ramen", "price": 980, "recommended": true, "qty": 1, "forWhom": "Me" }]
  },
  "gpx": {                            // object (optional parsed GPX route & time analysis for hiking)
    "trackName": "Mt. Hehuan North Peak",
    "routeType": "loop",
    "hasTimestamps": false,
    "distanceKm": 4.1,
    "gainM": 370,
    "lossM": 370,
    "minEleM": 2975,
    "maxEleM": 3422,
    "estSec": 8880,
    "paceFactor": 1,
    "plannedStartTime": "06:00",
    "ep": 7.8,                        // Effort Point = distanceKm + (gainM / 100)
    "epPerHour": 3.2                  // Speed Index = ep / (totalSec_or_estSec / 3600)
  },
  "fallback": {                       // object (optional contingency alternative)
    "name": "Afuri Ramen Harajuku",
    "address": "1-1-7 Jingumae, Shibuya",
    "note": "Backup option if Ichiran line exceeds 30 mins",
    "mapsUrl": "https://maps.google.com/?cid=456",
    "rating": 4.3,
    "userRatingsTotal": 1820
  }
}
\`\`\`

### FieldLog Schema (\`trip.logs[]\`)
\`\`\`json
{
  "id": "log_abc123",                 // string (auto-assigned if omitted)
  "sid": "s_123456",                  // string (optional linked segment ID)
  "tag": "avoid",                     // string ("avoid" | "tip" | "highlight")
  "text": "Arrive before 11:00 or queue exceeds 1 hour",
  "shareable": true,                  // boolean (default true; false hides from shared companion page)
  "media": [],                        // AttachmentRef[] (voice audio or field video stored in KV Vault)
  "createdAt": 1729000000000          // number (epoch timestamp ms)
}
\`\`\`

### Wishlist Item Schema
\`\`\`json
{
  "id": "w_98765",                    // string (unique wish ID)
  "from": "TPE",                      // string (origin airport IATA)
  "dest": "KIX",                      // string (destination airport or region)
  "days": "6",                        // string (preferred trip length)
  "month": "November",                // string (preferred travel window)
  "budget": "NT$35,000",              // string (target budget or max ticket price)
  "note": "Autumn maple season flight deals", // string (free-text tracking note)
  "updatedAt": 1729000000000          // number (epoch timestamp ms)
}
\`\`\`

---

## 4. Comprehensive API Endpoints Specification

### 4.1 System & Diagnostics

#### \`GET /api/v1/status\`
Returns instance health, version, \`capabilities\`, \`docs\` discovery URLs, metric counts, and configured integrations. **MANDATORY**: All agents MUST call this endpoint before every workflow/call and re-fetch \`docs.llmsFullTxt\` / \`docs.skillMd\` if \`version\` or \`capabilities\` changed.
- **Request**: No body required.
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "service": "888travel",
  "version": "${API_VERSION}",
  "instance": "https://travel.david888.com",
  "serverTime": "2026-12-29T00:00:00.000Z",
  "totalTrips": 4,
  "upcomingTrips": 4,
  "draftTrips": 0,
  "totalWishes": 1,
  "upcomingDeadlinesCount": 2,
  "overdueDeadlinesCount": 0,
  "capabilities": [
    "trips_crud",
    "gpx_hiking",
    "gpx_ep_effort_point",
    "trail_video",
    "tickets_pass",
    "dual_timezone",
    "fx_rates",
    "field_logs",
    "multi_spot_nav",
    "macro_routes_rain_plan",
    "per_day_route_switching",
    "weather_rain_auto_switch",
    "unscheduled_pocket",
    "taiwan_open_data",
    "files_vault",
    "multimodal_ingest",
    "reference_links",
    "restaurant_menu_preorder",
    "markdown_export",
    "deadlines_radar",
    "cost_tracking",
    "per_person_budget_rollups",
    "cash_only_reminder",
    "local_currency_fx_conversion",
    "destination_tip_culture",
    "documents_expiry",
    "share_privacy_ttl",
    "readonly_share_timeline",
    "itinerary_validate",
    "offline_bundle",
    "packing_list",
    "template_clone",
    "today_live_status"
  ],
  "docs": {
    "version": "${API_VERSION}",
    "llmsTxt": "https://travel.david888.com/llms.txt",
    "llmsFullTxt": "https://travel.david888.com/llms-full.txt",
    "skillMd": "https://travel.david888.com/skill.md"
  },
  "integrations": {
    "llm": { "configured": true, "provider": "groq", "model": "qwen/qwen3.8-27b" },
    "googlePlaces": { "configured": true },
    "googleCalendar": { "configured": true },
    "resend": { "configured": true }
  }
}
\`\`\`

---

### 4.2 Trips Management

#### \`GET /api/v1/trips\`
Retrieves all trips sorted chronologically by start date.
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "count": 1,
  "trips": [
    {
      "id": "t_tokyo_2026",
      "from": "TPE",
      "to": "NRT",
      "start": "2026-10-15",
      "end": "2026-10-20",
      "activeRoute": "sunny",
      "dayRoutes": { "2026-10-16": "rain" },
      "label": "Tokyo Autumn Voyage",
      "timezone": "Asia/Tokyo",
      "segmentCount": 5,
      "segments": [ ... ]
    }
  ]
}
\`\`\`

#### \`GET /api/v1/trips/:id\`
Retrieves single trip details by ID.
- **Response**: \`200 OK\`

#### \`POST /api/v1/trips\`
Creates a new trip.
- **Request Body**:
\`\`\`json
{
  "from": "TPE",
  "to": "NRT",
  "start": "2026-10-15",
  "end": "2026-10-20",
  "activeRoute": "sunny",
  "dayRoutes": { "2026-10-16": "rain" },
  "label": "Tokyo Autumn Voyage",
  "notes": "Trip planned by AI assistant",
  "timezone": "Asia/Tokyo",
  "segments": [ ... ]
}
\`\`\`
- **Response**: \`201 Created\`

#### \`PUT /api/v1/trips/:id\`
Updates an existing trip's properties (\`from\`, \`to\`, \`start\`, \`end\`, \`activeRoute\`, \`dayRoutes\`, \`label\`, \`notes\`, \`timezone\`, \`homeTimezone\`, \`currency\`, \`photo\`).
- **Per-Day Route Switching (\`dayRoutes\`)**: Keys can be \`YYYY-MM-DD\` or \`"D2"\` / \`"2"\` (auto-resolved on dated trips). Merges keys into existing \`dayRoutes\`: set \`{ "dayRoutes": { "2026-10-16": "雨天休館第3案", "2026-10-17": "停飛延泊備案" } }\` to switch D2 & D3 independently while keeping D1 on \`sunny\`; send \`"2026-10-16": ""\` to clear one day, or \`"dayRoutes": null\` / \`{}\` to reset all overrides. Combine with \`end\` extension when a flight delay adds extra days!
- **Response**: \`200 OK\`

#### \`POST /api/v1/trips/:id/set-dates\`
Locks a concrete departure date onto an undated multi-day draft trip (\`dateUndecided: true\`) and converts relative \`day\` segments and \`dayRoutes\` into concrete calendar dates (segments with \`unscheduled: true\` remain in the Unscheduled Pocket).
- **Request Body**: \`{ "start": "2026-11-10", "end": "2026-11-12" }\` (\`end\` optional, defaults from \`days\`)
- **Response**: \`200 OK\`

#### \`DELETE /api/v1/trips/:id\`
Deletes a trip and its itinerary.
- **Response**: \`200 OK\`

---

### 4.3 Segments & Fallback Orchestration

#### \`POST /api/v1/trips/:id/segments\`
Appends one or more itinerary segments to an existing trip. Supports unlimited \`route\` strings (\`"sunny"\`, \`"rain"\`, \`"plan_a"\`, \`"plan_b"\`, \`"plan_c"\`, \`"backup"\`, or any custom scenario such as \`"雨天休館第3案"\`, \`"停飛延泊備案"\`; blank = core shared across every route) and \`unscheduled: true\` (adds to Unscheduled Pocket without assigning day/date).
- **Batch Support**: Accepts either a single segment object \`{ ... }\` or an array of segment objects \`[ { ... }, { ... } ]\`.
- **Request Body (Batch Example)**:
\`\`\`json
[
  {
    "type": "flight",
    "name": "BR198 TPE to NRT",
    "start": "2026-10-15T08:50",
    "end": "2026-10-15T13:15",
    "conf": "BR-78910",
    "note": "Terminal 2, Seat 12A"
  },
  {
    "type": "restaurant",
    "name": "Ginza Kagari Ramen",
    "address": "6-4-12 Ginza, Chuo-ku, Tokyo",
    "start": "2026-10-15T18:00",
    "route": "sunny",
    "note": "Famous Tori Paitan ramen",
    "fallback": {
      "name": "Kyushu Jangara Ginza",
      "address": "6-12-1 Ginza, Chuo-ku, Tokyo",
      "note": "Quick tonkotsu backup"
    }
  }
]
\`\`\`
- **Response**: \`201 Created\`

#### \`PUT /api/v1/trips/:id/segments/:sid\`
Updates an existing segment (\`type\`, \`name\`, \`address\`, \`spots\`, \`route\`, \`unscheduled\`, \`note\`, \`start\`, \`end\`, \`conf\`, \`fallback\`, \`rating\`, \`openNow\`, \`mapsUrl\`, \`videoUrl\`, \`gpx\`, \`attachments\`, \`menu\`). Send \`"spots": null\` to clear navigation pins (also accepts aliases \`waypoints\`, \`pins\`, \`navPoints\`), \`"route": ""\` to clear route assignment (making it core shared), and \`"unscheduled": true\` to move into Unscheduled Pocket.
- **Response**: \`200 OK\`

#### \`DELETE /api/v1/trips/:id/segments/:sid\`
Removes a segment from the trip and records its confirmation reference into \`deletedSegs\` tombstone store to prevent resurrection.
- **Response**: \`200 OK\`

#### \`POST /api/v1/trips/:id/segments/:sid/swap-fallback\`
1-Click Contingency Swap: Swaps the active primary plan with its configured fallback alternative.
- **Request**: No body required.
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "swapped": true,
  "segment": {
    "sid": "s_123456",
    "name": "Kyushu Jangara Ginza",
    "address": "6-12-1 Ginza, Chuo-ku, Tokyo",
    "note": "Quick tonkotsu backup",
    "fallback": {
      "name": "Ginza Kagari Ramen",
      "address": "6-4-12 Ginza, Chuo-ku, Tokyo",
      "note": "Famous Tori Paitan ramen"
    }
  }
}
\`\`\`

---

### 4.4 Google Places Discovery

#### \`POST /api/v1/places/search\`
Queries Google Places API for verified venues, ratings, review counts, and open status.
- **Request Body**:
\`\`\`json
{
  "query": "Ginza Kagari Ramen Tokyo",
  "language": "zh-TW" // optional, defaults to "zh-TW"
}
\`\`\`
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "count": 5,
  "results": [
    {
      "placeId": "ChIJb7c_...",
      "name": "Ginza Kagari Main Branch",
      "address": "6-4-12 Ginza, Chuo-ku, Tokyo",
      "rating": 4.4,
      "userRatingsTotal": 3120,
      "priceLevel": 2,
      "openNow": true,
      "types": ["restaurant", "food", "point_of_interest"],
      "mapsUrl": "https://www.google.com/maps/search/?api=1&query=..."
    }
  ]
}
\`\`\`

#### \`POST /api/v1/places/details\`
Retrieves detailed information for a specific Google Place ID.
- **Request Body**:
\`\`\`json
{
  "placeId": "ChIJb7c_...",
  "language": "zh-TW"
}
\`\`\`
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "place": {
    "placeId": "ChIJb7c_...",
    "name": "Ginza Kagari Main Branch",
    "address": "6-4-12 Ginza, Chuo-ku, Tokyo",
    "rating": 4.4,
    "userRatingsTotal": 3120,
    "openNow": true,
    "weekdayText": [
      "Monday: 11:00 AM – 3:30 PM, 5:30 – 10:00 PM",
      "Tuesday: 11:00 AM – 3:30 PM, 5:30 – 10:00 PM"
    ],
    "phone": "+81 3-6263-8900",
    "website": "http://example.com",
    "mapsUrl": "https://maps.google.com/..."
  }
}
\`\`\`

---

### 4.5 Wishlist & Airfare Radar

#### \`GET /api/v1/wishes\`
Retrieves all tracked wishlist radar items.
- **Response**: \`200 OK\`

#### \`POST /api/v1/wishes\`
Creates or updates a wishlist radar item.
- **Request Body**:
\`\`\`json
{
  "from": "TPE",
  "dest": "KIX",
  "days": "6",
  "month": "November",
  "budget": "NT$35,000",
  "note": "Direct flight preferred for autumn foliage"
}
\`\`\`
- **Response**: \`201 Created\`

#### \`DELETE /api/v1/wishes/:id\`
Deletes a tracked wishlist item.
- **Response**: \`200 OK\`

---

### 4.6 Synchronization & Snapshots

#### \`POST /api/v1/sync\`
Triggers an immediate background synchronization pass with Google Calendar and Gmail.
- **Query Params**: \`?only=gmail\` (optional, runs email-only drain).
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "syncStats": {
    "gmail": {
      "parsed": 2,
      "filed": 2,
      "unfiled": 0,
      "failed": 0,
      "remaining": 0
    }
  }
}
\`\`\`

#### \`GET /api/v1/backups\`
Lists all available weekly automated cloud snapshots and pre-restore snapshots.
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "backups": [
    { "slot": "0", "at": 1728200000000, "trips": 4 },
    { "slot": "1", "at": 1727600000000, "trips": 4 }
  ]
}
\`\`\`

#### \`GET /api/v1/export\`
Exports a full JSON snapshot of trips, wishes, and home configuration.
- **Response**: \`200 OK\`

---

### 4.7 In-App AI Copilot Chat

#### \`POST /api/v1/copilot/chat\`
Allows external agents or companion tools to chat directly with 888travel's internal AI copilot with active trip context.
- **Request Body**:
\`\`\`json
{
  "currentTripId": "t_tokyo_2026",
  "messages": [
    { "role": "user", "content": "推薦淺草寺附近的道地鰻魚飯，並給出備案方案。" }
  ]
}
\`\`\`
- **Response**: \`200 OK\`
\`\`\`json
{
  "ok": true,
  "reply": "推薦您前往「淺草色川 (Irokawa)」，這是一家創立於 1861 年的百年江戶前蒲燒鰻魚老店...\\n\\n:::proposal\\n{\\n  \\"action\\": \\"add_segments\\",\\n  \\"tripId\\": \\"t_tokyo_2026\\",\\n  \\"segments\\": [\\n    {\\n      \\"type\\": \\"restaurant\\",\\n      \\"name\\": \\"淺草鰻魚 色川 (Irokawa)\\",\\n      \\"address\\": \\"2-6-1 Kaminarimon, Taito-ku, Tokyo\\",\\n      \\"start\\": \\"2026-10-16T12:00\\",\\n      \\"note\\": \\"百年名店，炭火現烤蒲燒鰻\\",\\n      \\"fallback\\": {\\n        \\"name\\": \\"初小川 (Hatsukogawa)\\",\\n        \\"address\\": \\"2-8-4 Kaminarimon, Taito-ku, Tokyo\\",\\n        \\"note\\": \\"色川客滿時的備案，同樣是炭香濃郁的江戶名家\\"\\n      }\\n    }\\n  ]\\n}\\n:::",
  "provider": "groq",
  "model": "llama-3.3-70b-versatile"
}
\`\`\`

---

### 4.8 KV Travel File Vault & GPX Parser

#### \`GET /api/v1/files\`
Lists metadata of files stored in the authenticated user's KV File Vault. Optional query: \`?tripId=<trip_id>\`.

#### \`POST /api/v1/files\`
Uploads a file (PDF, PNG/JPEG/WEBP screenshot, Markdown \`.md\`, DOCX, \`.gpx\`) up to 10 MB via either \`multipart/form-data\` (\`file\`, \`kind\`, \`tripId\`, \`sid\`, \`note\`) or \`application/json\` (\`{ "name": "ticket.pdf", "mime": "application/pdf", "contentBase64": "...", "kind": "ticket", "tripId": "...", "sid": "..." }\`). If \`.gpx\` is uploaded, parsed GPX metrics are returned alongside the \`file\` ref.

#### \`GET /api/v1/files/:fid\`
Downloads or previews a stored file. Pass \`?download=1\` to force \`Content-Disposition: attachment\`.

#### \`DELETE /api/v1/files/:fid\`
Deletes a file blob from KV and unlinks its attachment reference from any trip or segment.

#### \`POST /api/v1/gpx/parse\`
Server-side GPX track/route/time parser. Accepts raw GPX XML (\`Content-Type: application/gpx+xml\`) or JSON \`{ "xml": "...", "fileName": "trail.gpx", "timezone": "Asia/Taipei", "tripId": "...", "apply": true }\`. Computes distance, 3m-hysteresis gain/loss, DIN 33466 duration, moving vs. rest time, waypoint splits, **Effort Point** (\`ep = distanceKm + gainM / 100\`), and **Speed Index** (\`epPerHour = ep / hours\`, using actual watch elapsed time when timestamps exist or \`estSec * paceFactor\`).

---

### 4.9 Multimodal, Document & URL Smart Ingestion

#### \`POST /api/v1/ingest\`
Parses travel artifacts into structured segments, confirmation codes, restaurant menus, or link bookmarks. Accepts \`multipart/form-data\` or \`application/json\`:
- **Image Screenshots** (\`png\`, \`jpg\`, \`webp\`): Flight boarding passes, hotel confirmations, train QR tickets, or restaurant menu photos (vision model extraction).
- **Documents** (\`pdf\`, \`.md\`, \`.txt\`, \`.docx\`): Native PDF/multimodal reading or text extraction to structure itineraries and bookings.
- **Public URLs** (\`url\`): SSRF-safe page fetcher (extracts title, OG tags, JSON-LD, readable text, or direct \`.gpx\` files) with optional \`recommendedBy\` credit.
- **Options**: \`mode\` (\`"auto"|"booking"|"menu"|"link"|"doc"\`), \`tripId\`, \`sid\`, \`saveFile\` (default \`true\`), \`apply\` (boolean to auto-persist extracted results).

---

### 4.10 Reference Links, Trail Videos, Field Logs, Pre-Orders & Markdown Export

#### \`POST /api/v1/trips/:id/links\`
Adds or updates a traveler reference link (\`{ "url": "https://...", "title": "...", "category": "food|hike|stay|transport|guide|shopping|other", "recommendedBy": "Friend", "summary": "..." }\`).

#### \`DELETE /api/v1/trips/:id/links/:lid\`
Removes a reference link bookmark from the trip.

#### \`POST /api/v1/trips/:id/logs\`
Adds or updates a field journal / reflection / avoid-lesson note (\`{ "sid": "optional_seg_id", "tag": "avoid|tip|highlight", "text": "...", "shareable": true, "media": [{ "id": "f_...", ... }] }\`). Upload voice/video recordings via \`POST /api/v1/files\` first and attach their returned \`file\` refs in \`media\`.

#### \`DELETE /api/v1/trips/:id/logs/:lid\`
Deletes a field log entry from the trip.

#### \`PUT /api/v1/trips/:id/segments/:sid/menu\`
Sets or updates restaurant menu items and pre-ordered quantities (\`{ "currency": "JPY", "sourceUrl": "...", "items": [{ "name": "...", "originalName": "...", "price": 1800, "recommended": true, "qty": 2, "forWhom": "Me" }] }\`). Send \`null\` to clear.

#### \`GET /api/v1/trips/:id/export\`
Exports a single trip dossier as Markdown (\`?format=markdown\`, default) or JSON (\`?format=json\`).

---

### 4.11 Taiwan Tourism Open Data (On-Demand Proxy)

#### \`GET /api/v1/taiwan/travel\`
On-demand search of Taiwan Tourism Administration Open Data (\`media.taiwan.net.tw\`) without storing bulky datasets locally.
- **Query Params**: \`type\` (\`Attraction\` | \`Activity\` | \`Trail\` | \`Bicycle\` | \`Restaurant\` | \`Hotel\`), \`q\` (optional keyword filter), \`sort\` (\`id\` default), \`dir\` (\`descending\` default), \`page\` (1-based).
- **Response**: \`200 OK\` returning \`{ ok: true, type, items: [{ id, uid, name, region, address, coverImage, url }] }\`.

#### \`GET /api/v1/taiwan/travel/detail\`
Fetches structured JSON metadata and open-licensed images for a Taiwan Tourism item.
- **Query Params**: \`id\` (e.g. \`attraction_000123\`).
- **Response**: \`200 OK\` returning \`{ ok: true, item: { id, name, description, region, town, address, openTime, tel, website, lat, lng, coverImage, images: [] } }\`.

#### \`GET /api/v1/taiwan/photo\`
Searches open-licensed Taiwan tourism photos (\`media.taiwan.net.tw\`) for a Chinese or Taiwan spot query (\`?q=阿里山\`).
- **Response**: \`200 OK\` returning \`{ ok: true, query, photos: [{ url, title, source }] }\`.

---

### 4.12 Deadlines Radar, Cost Rollups & Traveler Documents

#### \`GET /api/v1/deadlines\`
Aggregates upcoming and overdue deadlines across all trips, segments, unpaid \`cost.dueDate\` balances, and traveler document expiry warnings (e.g., <6-month passport check on international trips, driver license coverage on car rentals).
- **Query Params**: \`days\` (default \`30\`), \`includeDone\` (\`1\` | \`0\`), \`tripId\` (optional filter).
- **Response**: \`200 OK\` returning \`{ ok: true, days, count, overdueCount, deadlines: [{ did, source, tripId, sid, docId, type, at, note, done, overdue, daysLeft }] }\`.

#### \`POST /api/v1/deadlines\` / \`PATCH /api/v1/deadlines/:did\` / \`DELETE /api/v1/deadlines/:did\`
Create, toggle (\`done: true|false\`), update, or remove a Trip/Segment deadline item.
- **POST Body**: \`{ tripId, sid?, type: "lottery"|"apply"|"cancel"|"payment"|"checkin"|"doc"|"custom", at: "YYYY-MM-DD", note }\`.

#### \`GET /api/v1/documents\` & \`PUT /api/v1/documents\`
Manage personal traveler credentials (\`documents: [{ id, type: "passport"|"driver_license"|"idp"|"insurance"|"membership"|"other", label, expiresAt: "YYYY-MM-DD", number?, note? }]\`).

---

### 4.13 Itinerary Feasibility Validation & Template Cloning

#### \`POST /api/v1/trips/:id/validate\`
Validates a trip's itinerary for operational conflicts:
- Time overlaps on timed segments (multi-day \`hotel\` stays excluded from daytime overlap checks; untagged main stops do not false-overlap alternate routes like \`rain\`, while fixed \`flight\`/\`rail\` schedules check across routes)
- Hotel check-in / stay window conflicts (1-night defaults + undecided draft days)
- Hiking GPX sunset / darkness risk using solar sunset calculation
- Tight transfer intervals (<15 min) between consecutive venues
- Document expiry issues (passport <6-month rule for international trips; driver license coverage for \`car\`)
- **Optional Body**: \`{ checkPlaces: true, route?: "" }\` to additionally verify Google Places opening hours (\`periods\`).
- **Response**: \`200 OK\` returning \`{ ok: true, valid, errorCount, warnCount, issues: [{ code, severity, day?, route?, sid?, name, message }], costSummary }\`.

#### \`POST /api/v1/trips/:id/clone-template\`
Creates a clean undecided template draft from an existing trip: converts dated items to relative \`day\`/\`endDay\`, strips \`ticket\`/\`pass\` attachments & field logs, clears booking confirmation codes (\`conf\`), deadlines, live tracking (\`liveStatus\`/\`actualAt\`), cost \`dueDate\`/\`paidAmount\`, and share/calendar links while keeping route alternatives (\`route\`), places, menus, GPX data, estimated budget amounts, and resetting \`packing[]\` items to \`checked: false\`.
- **Optional Body**: \`{ label?, versionTag? }\`.

---

### 4.14 Packing Checklist & Read-Only Share Privacy/TTL

#### \`GET /api/v1/trips/:id/packing\` & \`PUT /api/v1/trips/:id/packing\`
Read or replace \`trip.packing[]\` (\`{ packing: [{ id?, name, category?, checked }] }\`).
- **Role & Activity Categories**: \`intl\` (passport/eSIM/adapter), \`women\` (feminine care, <=100ml skincare/makeup, lip/hair care), \`drive\` (car rental license + IDP/JP translation, driver's physical credit card, phone mount/charger), \`ski\` (goggles, waterproof gloves, padded shorts/knee guards, wool ski socks, thermal base layers, warmers), \`hike\`, \`beach\` (reef-safe sunscreen, waterproof pouch, rash guard, seasickness meds), \`family\`, \`baby\` (diapers, formula thermos, fever meds, compact stroller), \`senior\` (+3 days chronic Rx meds, folding cane/knee brace), \`work\` (GaN charger, batteries, VPN/2FA).
- **Agent Rule**: **ALWAYS proactively ask** how many travelers, who is traveling (genders, kids, infants, seniors), and planned activities/transport (car rental, skiing, hiking, beach) before setting \`travelers\` and generating tailored \`packing[]\` items.

#### \`POST /api/v1/trips/:id/share\`
Creates, updates, or revokes a read-only companion timeline link (\`/t/:token\`).
- **Body**: \`{ hideSensitive?: boolean, expiresDays?: number|null, expiresAt?: string|null, revoke?: boolean }\` (omitted options preserve existing settings on update; \`expiresDays: 0\` or \`expiresAt: null\` clears expiry).
- When \`hideSensitive: true\`, costs, booking codes (\`conf\`), and both \`ticket\` and \`pass\` files (including on logs) are stripped from \`/t/:token\` and \`/t/:token/files/:fid\`. Expired links return HTTP \`410\`.
`;

const SKILL_MD = `---
name: 888travel-planner
version: "${API_VERSION}"
description: Comprehensive autonomous travel planning, itinerary management, Google Places exploration, Taiwan Tourism Open Data, contingency fallback orchestration, field logging, and wishlist radar skill for 888travel.
---

# 888travel Travel Planner Skill

> **⚠️ MANDATORY PRE-CALL CHECK**: Before EVERY task or API call sequence, call \`GET /api/v1/status\` (or check \`X-888travel-Version\`) and verify \`version\` (\`${API_VERSION}\`) and \`capabilities\`. If the live version differs from your cached skill/instructions, **immediately re-fetch** \`/llms.txt\` (\`docs.llmsTxt\`), \`/skill.md\` (\`docs.skillMd\`), and \`/llms-full.txt\` (\`docs.llmsFullTxt\`) before proceeding.

Use this skill when tasked with researching, structuring, modifying, or managing travel itineraries in 888travel. This skill gives you direct RESTful API access to manage multi-day trips, granular itinerary items (including GPX trails, trail videos \`videoUrl\`, and tickets/passes), Google Places discovery, contingency fallback plans, field logs (\`avoid\`/\`tip\`/\`highlight\` + audio/video), wishlist radar, backups, and synchronizations.

## Configuration & Headers
- **Base URL**: \`https://<your-instance-domain>/api/v1\`
- **Headers**:
  \`\`\`http
  Authorization: Bearer <AGENT_API_KEY>
  Content-Type: application/json
  \`\`\`

## 8 Standard Categories
Every itinerary segment must strictly use one of the following 8 categories:
1. \`flight\` ✈️: Flights, connections, airport departure/arrival.
2. \`hotel\` 🏨: Accommodations, hotels, ryokans, resorts, Airbnbs.
3. \`restaurant\` 🍽️: Dining, restaurants, food stalls, cafes, bars.
4. \`rail\` 🚆: Trains, Shinkansen, high-speed rail, subways.
5. \`car\` 🚗: Rental cars, car hire pick-up and drop-off.
6. \`ride\` 🚕: Taxis, airport transfers, ride-hailing services.
7. \`hike\` 🥾: Hiking trails, mountaineering routes, and GPX tracks.
8. \`other\` 📍: Sightseeing attractions, museums, activities, meetings.

## Multi-Day Parallel Routes, Per-Day Switching (Unlimited Routes) vs Single-Slot Fallback
888travel supports **BOTH** whole-day/multi-scenario parallel itineraries AND single-stop backups — **do NOT assume backups are limited to 1 single-slot fallback or 2 routes**:

1. **Unlimited Multi-Day / Per-Day Routes (\`segment.route\` + \`trip.dayRoutes\` + \`trip.activeRoute\`)**:
   - Assign **unlimited** route labels on \`segment.route\`: \`"sunny"\` (☀️), \`"rain"\` (🌧️), \`"plan_a"\`, \`"plan_b"\`, \`"plan_c"\`, \`"backup"\`, or **any custom string** (e.g. \`"雨天休館第3案"\`, \`"停飛延泊備案"\`). Leave \`route: ""\` on shared core items (flights, rail, hotels) so they stay visible across all routes.
   - Switch **each day independently** via \`trip.dayRoutes\` (without changing D1 or D3 when D2 changes!):
     - Example: D1 passed on \`sunny\`, D2 hits rain + museum closed so D2 switches to a 3rd route (\`"雨天休館第3案"\`), D3 hits a flight cancellation (neither sunny nor rainy!) so D3 extends \`trip.end\` (+1 day) and switches to \`"停飛延泊備案"\`:
1) Append parallel route segments (any number of variants per day) via \`POST /api/v1/trips/:id/segments\`:
\`\`\`json
[
  { "type": "hotel", "name": "Shinjuku Hotel (Core)", "start": "2026-10-15", "end": "2026-10-18", "route": "" },
  { "type": "other", "name": "D2 Outdoor Park", "start": "2026-10-16T10:00", "route": "sunny" },
  { "type": "other", "name": "D2 Art Museum", "start": "2026-10-16T10:00", "route": "rain" },
  { "type": "other", "name": "D2 Rain + Museum Closed Plan 3 (Aquarium & Mall)", "start": "2026-10-16T10:00", "route": "雨天休館第3案" },
  { "type": "flight", "name": "D3 Original Return Flight", "start": "2026-10-17T18:00", "route": "sunny" },
  { "type": "hotel", "name": "D3 Flight-Delay Extra Night + Rebooking", "start": "2026-10-17T19:00", "end": "2026-10-18T11:00", "route": "停飛延泊備案" }
]
\`\`\`
2) Switch ONLY D2 & D3 (and extend \`end\` on flight cancellation) via \`PUT /api/v1/trips/:id\` (D1 stays \`sunny\`):
\`\`\`json
{
  "end": "2026-10-18",
  "activeRoute": "sunny",
  "dayRoutes": {
    "2026-10-16": "雨天休館第3案",
    "2026-10-17": "停飛延泊備案"
  }
}
\`\`\`
2. **Single-Slot Fallback (\`fallback\`) & "OR" Candidates (\`spots[]\`)**:
   - Attach one 1-click swappable backup in \`fallback\` (\`swap_fallback\`), OR up to 20 candidate pins in \`spots[]\` (e.g. lunch "3-choice").
3. **Unscheduled Pocket (\`unscheduled: true\`)**:
   - For inspiration or backup options not yet tied to any day, set \`"unscheduled": true\` so they live in **"📌 未定行程口袋"** (never forced onto Day 1, even when \`set_trip_dates\` runs).

\`\`\`json
{
  "type": "restaurant",
  "name": "水社午餐（三選一）",
  "address": "南投縣魚池鄉水社商圈",
  "start": "2026-10-16T12:15",
  "route": "sunny",
  "spots": [
    { "name": "一麵堂", "address": "南投縣魚池鄉名勝街", "note": "冷氣開放" },
    { "name": "魚池鄉臺灣小吃", "address": "南投縣魚池鄉水社碼頭" },
    { "name": "蒸開心家常菜" }
  ],
  "fallback": {
    "name": "Alternative Backup Restaurant",
    "address": "Backup Address nearby",
    "note": "Backup in case line exceeds 30m or booked out"
  }
}
\`\`\`

---

## Available Tool Actions & Endpoints

### 1. \`get_status\`
Check instance health, version, trip counts, and active integration flags.
- **Method**: \`GET /api/v1/status\`

### 2. \`list_trips\`
Retrieve all existing trips to check dates, \`activeRoute\`, \`dayRoutes\`, or find a trip ID.
- **Method**: \`GET /api/v1/trips\`

### 3. \`get_trip\`
Fetch complete trip details including all segments and notes.
- **Method**: \`GET /api/v1/trips/:id\`

### 4. \`create_trip\`
Create a new multi-day trip container (supports fixed dates, \`dateUndecided: true\` + \`days\` drafts, \`travelers\`, \`budget\`, \`currency\`, \`activeRoute\`, and per-day \`dayRoutes\`).
- **Method**: \`POST /api/v1/trips\`
- **Payload**:
  \`\`\`json
  {
    "from": "TPE",
    "to": "NRT",
    "start": "2026-10-15",
    "end": "2026-10-20",
    "currency": "JPY",
    "travelers": 4,
    "budget": 180000,
    "activeRoute": "sunny",
    "dayRoutes": { "2026-10-16": "rain" },
    "label": "Tokyo Autumn Voyage",
    "timezone": "Asia/Tokyo",
    "notes": "Autumn trip to Tokyo and Hakone"
  }
  \`\`\`

### 4b. \`set_trip_dates\`
Lock a departure date on an undecided multi-day draft trip and automatically map relative \`day\` segments + \`dayRoutes\` to calendar dates (preserving \`unscheduled: true\` pocket items).
- **Method**: \`POST /api/v1/trips/:id/set-dates\`
- **Payload**: \`{ "start": "2026-11-10" }\` (optional \`"end"\`).

### 5. \`update_trip\`
Modify trip dates (e.g. extend \`end\`), destination, \`travelers\`, \`budget\`, \`currency\`, \`activeRoute\`, per-day \`dayRoutes\` (merges keys; pass \`""\` per day or \`null\` to clear), notes, timezone, or photo.
- **Method**: \`PUT /api/v1/trips/:id\`

### 6. \`delete_trip\`
Delete a trip and its entire itinerary.
- **Method**: \`DELETE /api/v1/trips/:id\`

### 7. \`add_segments\` (Batch or Single)
Add itinerary items to a trip (supports \`route\`, \`unscheduled\`, \`spots\`, \`fallback\`, \`gpx\`, \`menu\`, and \`cost\` with \`perPerson\`, \`pax\`, \`paymentMethod: "cash_only"|"card"|"mobile"|"transfer"|"any"\`). Pass an array of items for high-performance batch creation.
- **Method**: \`POST /api/v1/trips/:id/segments\`
- **Payload**:
  \`\`\`json
  [
    {
      "type": "flight",
      "name": "BR198 TPE to NRT",
      "start": "2026-10-15T08:50",
      "end": "2026-10-15T13:15",
      "note": "Terminal 2, Seat 12A",
      "conf": "BR-78910"
    },
    {
      "type": "restaurant",
      "name": "Ginza Kagari Ramen",
      "address": "6-4-12 Ginza, Chuo-ku, Tokyo",
      "start": "2026-10-15T18:00",
      "route": "rain",
      "note": "Famous Tori Paitan ramen",
      "cost": {
        "perPerson": 1600,
        "pax": 4,
        "currency": "JPY",
        "paymentMethod": "cash_only"
      },
      "fallback": {
        "name": "Kyushu Jangara Ginza",
        "address": "6-12-1 Ginza, Chuo-ku, Tokyo",
        "note": "Quick tonkotsu backup"
      }
    }
  ]
  \`\`\`

### 8. \`update_segment\`
Update an individual itinerary item (including \`route\`, \`unscheduled\`, \`spots\`, \`cost\`, \`fallback\`, dates).
- **Method**: \`PUT /api/v1/trips/:id/segments/:sid\`

### 9. \`delete_segment\`
Delete a segment. Deletion is automatically tombstoned to prevent calendar/email sync resurrection.
- **Method**: \`DELETE /api/v1/trips/:id/segments/:sid\`

### 10. \`swap_fallback\`
1-Click Contingency Swap: Promotes the configured fallback plan to primary and sets the former primary as fallback.
- **Method**: \`POST /api/v1/trips/:id/segments/:sid/swap-fallback\`

### 11. \`search_places\`
Search Google Places for verified venues, ratings, review counts, and open status.
- **Method**: \`POST /api/v1/places/search\`
- **Payload**:
  \`\`\`json
  {
    "query": "Ginza Kagari Ramen",
    "language": "zh-TW"
  }
  \`\`\`

### 12. \`get_place_details\`
Retrieve operating hours, phone, website, and location details for a Google Place ID.
- **Method**: \`POST /api/v1/places/details\`
- **Payload**:
  \`\`\`json
  {
    "placeId": "ChIJb7c_..."
  }
  \`\`\`

### 13. \`list_wishes\`
List tracked travel wishlist destinations, preferred months, and budgets.
- **Method**: \`GET /api/v1/wishes\`

### 14. \`add_wish\`
Add or update a travel wishlist item.
- **Method**: \`POST /api/v1/wishes\`
- **Payload**:
  \`\`\`json
  {
    "from": "TPE",
    "dest": "KIX",
    "days": "6",
    "month": "November",
    "budget": "NT$35,000",
    "note": "Autumn foliage direct flight"
  }
  \`\`\`

### 15. \`delete_wish\`
Delete a wishlist radar item.
- **Method**: \`DELETE /api/v1/wishes/:id\`

### 16. \`trigger_sync\`
Trigger on-demand background sync with Google Calendar and Gmail.
- **Method**: \`POST /api/v1/sync\`

### 17. \`list_backups\`
List automated cloud snapshot backups.
- **Method**: \`GET /api/v1/backups\`

### 18. \`export_data\`
Download full instance JSON export.
- **Method**: \`GET /api/v1/export\`

### 19. \`chat_copilot\`
Query 888travel's internal AI copilot with active trip context.
- **Method**: \`POST /api/v1/copilot/chat\`
- **Payload**:
  \`\`\`json
  {
    "currentTripId": "t_tokyo_2026",
    "messages": [
      { "role": "user", "content": "Suggest a dinner spot near Shinjuku with a fallback." }
    ]
  }
  \`\`\`

### 20. \`upload_file\` / \`list_files\` / \`get_file\` / \`delete_file\`
Manage binary & text travel artifacts (tickets/passes with \`shareable\`, trail videos \`video/*\`, voice logs \`audio/*\`, PDFs, screenshots, \`.md\`, \`.docx\`, \`.gpx\`) in the KV File Vault.
- **Methods**: \`POST /api/v1/files\`, \`GET /api/v1/files\`, \`GET /api/v1/files/:fid\`, \`DELETE /api/v1/files/:fid\`

### 21. \`parse_gpx\`
Parse \`.gpx\` XML into simplified track geometry, elevation gain/loss, DIN 33466 hiking time, waypoint splits, **Effort Point** (\`ep = distanceKm + gainM / 100\`), and **Speed Index** (\`epPerHour = ep / hours\`) (\`apply: true\` creates a \`hike\` segment).
- **Method**: \`POST /api/v1/gpx/parse\`

### 22. \`ingest_artifact\`
Extract structured segments, flight/hotel confirmations, restaurant menus, or link bookmarks from screenshots, PDFs, Markdown, DOCX, or public URLs.
- **Method**: \`POST /api/v1/ingest\`

### 23. \`manage_trip_links\`
Add or delete traveler/friend recommendation link bookmarks on a trip.
- **Methods**: \`POST /api/v1/trips/:id/links\`, \`DELETE /api/v1/trips/:id/links/:lid\`

### 24. \`update_segment_menu\`
Populate or update restaurant menu dishes, original names, prices, and pre-order quantities (\`qty\`, \`forWhom\`).
- **Method**: \`PUT /api/v1/trips/:id/segments/:sid/menu\`

### 25. \`export_trip_markdown\`
Export a trip itinerary (including GPX stats, restaurant pre-orders, field logs, and links) as Markdown or JSON.
- **Method**: \`GET /api/v1/trips/:id/export?format=markdown\`

### 26. \`manage_field_logs\`
Record post-visit reflections, tips, or avoid warnings (optionally linked to \`sid\` and attaching voice/video \`media\` uploaded via \`POST /api/v1/files\`).
- **Methods**: \`POST /api/v1/trips/:id/logs\`, \`DELETE /api/v1/trips/:id/logs/:lid\`

### 27. \`taiwan_open_data\`
On-demand search of Taiwan Tourism Administration Open Data (\`media.taiwan.net.tw\`) for the latest attractions, trails, activities, and open-licensed Taiwan landscape photos (zero local data bloat).
- **Methods**: \`GET /api/v1/taiwan/travel?type=Attraction|Activity|Trail|Bicycle|Restaurant|Hotel&q=&sort=id&dir=descending\`, \`GET /api/v1/taiwan/travel/detail?id=attraction_...\`, \`GET /api/v1/taiwan/photo?q=\`

### 28. \`manage_deadlines\`
Query upcoming and overdue deadlines across all trips, unpaid cost due dates, and traveler document expiry warnings, or create/toggle/delete deadlines.
- **Methods**: \`GET /api/v1/deadlines?days=30\`, \`POST /api/v1/deadlines\`, \`PATCH /api/v1/deadlines/:did\`, \`DELETE /api/v1/deadlines/:did\`

### 29. \`manage_documents\`
Read or replace personal passports, driver licenses, IDPs, and travel insurance expiry dates (flags passports with <6 months validity before international departure).
- **Methods**: \`GET /api/v1/documents\`, \`PUT /api/v1/documents\`

### 30. \`validate_trip\`
Check itinerary feasibility before travel (time overlaps excluding multi-day hotel spans, hotel check-in conflicts, GPX sunset darkness risk, tight transfers, doc expiry, optional Google Places opening-hours verification).
- **Method**: \`POST /api/v1/trips/:id/validate\` (body optional \`{ "checkPlaces": true, "route": "" }\`)

### 31. \`manage_packing\`
Read or update per-trip collapsible packing checklist items (\`packing[]\`).
- **Methods**: \`GET /api/v1/trips/:id/packing\`, \`PUT /api/v1/trips/:id/packing\`
- **Supported Categories**: \`intl\` (passport/eSIM/adapter), \`women\` (feminine care, ≦100ml skincare/makeup), \`drive\` (car rental license + IDP/JP translation, driver's physical credit card, phone mount/charger), \`ski\` (goggles, waterproof gloves, padded shorts/knee guards, merino ski socks, thermal base layers, warmers), \`hike\`, \`beach\` (reef-safe sunscreen, waterproof pouch, rash guard, seasickness meds), \`family\`, \`baby\` (diapers, formula thermos, thermometer/fever meds, compact stroller), \`senior\` (+3 extra days chronic Rx meds, folding cane/knee brace), \`work\` (GaN charger, batteries/SD cards, VPN/2FA).
- **Mandatory Proactive Questioning**: Before writing a trip's packing list or final budget split, **proactively ask the user**: (1) total party size (\`travelers\`), (2) who is going (genders / women, children, infants, seniors, dietary/medical needs), and (3) planned transport or activities (car rental, skiing/snow, hiking, beach/water sports).

### 32. \`clone_trip_template\`
Save any trip as a reusable undecided multi-day template draft (preserves routes/GPX/menus, strips specific dates/bookings/costs, resets packing checkboxes).
- **Method**: \`POST /api/v1/trips/:id/clone-template\`

### 33. \`manage_share_link\`
Create, configure privacy/expiry (\`hideSensitive\`, \`expiresDays\`, \`expiresAt\`), or revoke (\`revoke: true\`) a read-only companion share link (\`/t/:token\`).
- **Method**: \`POST /api/v1/trips/:id/share\`

---

## Operational Guidelines for Agents
- **ALWAYS check latest API/Skill before calling**: At the start of every task/invocation, call \`GET /api/v1/status\`. If \`version\` or \`capabilities\` has changed since your cached instructions, **immediately re-fetch** \`/llms.txt\`, \`/skill.md\`, and \`/llms-full.txt\` (\`docs.llmsTxt\` / \`docs.skillMd\` / \`docs.llmsFullTxt\`) before making other API calls.
- **ALWAYS proactively ask who is traveling & generate tailored packing gear**: Do NOT assume everyone is a solo adult male backpacker. Ask the user **"有幾位旅伴？有哪些身分（例如女性友人、小孩、嬰幼兒、長輩）？會不會自駕租車、滑雪、登山或玩水？"** so you set \`trip.travelers\`, per-person \`cost\`, and push tailored \`PUT /api/v1/trips/:id/packing\` items (covering \`women\`, \`drive\`, \`ski\`, \`beach\`, \`baby\`, \`senior\`, \`hike\`, \`intl\`, etc.).
- When planning an entire itinerary, first call \`GET /api/v1/trips\` to find if a trip already exists for the dates, or create one using \`POST /api/v1/trips\` (set \`timezone\`, \`homeTimezone\`, \`travelers\`, and destination \`currency\` for international travel).
- Always query \`GET /api/v1/deadlines?days=30\` when asked what needs action soon, and record critical booking/permit dates in \`deadlines[]\` while keeping \`segment.cost\` focused on clean travel-planning estimates (\`amount\` or \`perPerson\`×\`pax\`, \`currency\`, \`paymentMethod: "cash_only"\`).
- After building or modifying a multi-stop itinerary, call \`POST /api/v1/trips/:id/validate\` to catch timing overlaps, sunset darkness risks on GPX hikes, or passport/license expiry issues.
- For hiking or scenic trails, attach \`videoUrl\` (YouTube or trail video link) alongside \`.gpx\` data when available; for attractions/museums, attach tickets (\`kind: "ticket"\` or \`"pass"\`).
- Use the batch \`POST /api/v1/trips/:id/segments\` endpoint to insert the entire itinerary in a single HTTP request to optimize token efficiency and speed.
- When the user shares lessons learned, warnings to avoid future mistakes, or voice/video reflections during/after a trip, record them via \`POST /api/v1/trips/:id/logs\`.
- Use \`spots\` (\`[{ "name": "...", "address": "...", "note": "..." }]\`) whenever a segment contains multiple navigation pins or undecided "OR" choices (e.g. 2–3 lunch candidates) so the user can tap any option to navigate in Google Maps directly.
- Use \`search_places\` before adding dining or attractions to ensure accurate names, ratings, and addresses. **Google Maps URL Rule**: Whenever constructing \`mapsUrl\` as \`https://www.google.com/maps/search/?api=1&...\`, you MUST ALWAYS include a non-empty \`query=\` (name or address) even when \`query_place_id=\` is provided—Google Maps rejects or fails on search URLs that omit \`query=\`. For point-to-point legs, formatting \`address\` as \`"Origin → Destination"\` automatically generates a \`/maps/dir/?api=1&origin=...&destination=...\` link.
`;
