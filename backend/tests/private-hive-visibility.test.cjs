const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const net = require("node:net");
const path = require("node:path");
const { test } = require("node:test");
const { Client } = require("pg");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
const TEST_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=",
  "base64",
);

function requestRaw(baseUrl, route, method = "GET", headers = {}) {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: route,
        method,
        headers,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

function getLocalDatabaseUrl() {
  const configuredUrl = process.env.DATABASE_URL;
  assert.ok(configuredUrl, "DATABASE_URL must be set for the isolated test.");

  const parsedUrl = new URL(configuredUrl);
  assert.ok(
    localHosts.has(parsedUrl.hostname),
    "Privacy integration tests only run against a loopback PostgreSQL host.",
  );
  return parsedUrl;
}

function profileHasPost(profile, postId) {
  return profile.posts.some((post) => post.id === postId);
}

function profileHasComment(profile, commentId) {
  return profile.comments.some((comment) => comment.id === commentId);
}

class ApiClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = "";
  }

  async request(method, route, body) {
    const headers = {};
    const isFormData = body instanceof FormData;
    if (body !== undefined && !isFormData) {
      headers["content-type"] = "application/json";
    }
    if (this.cookie) {
      headers.cookie = this.cookie;
    }

    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      ...(body === undefined
        ? {}
        : { body: isFormData ? body : JSON.stringify(body) }),
    });
    const setCookies = response.headers.getSetCookie
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie")].filter(Boolean);
    if (setCookies.length > 0) {
      this.cookie = setCookies[0].split(";")[0];
    }

    const responseBody = await response.json();
    return { status: response.status, body: responseBody };
  }

  requestResource(route, method = "GET", headers = {}) {
    return requestRaw(this.baseUrl, route, method, {
      ...(this.cookie ? { cookie: this.cookie } : {}),
      ...headers,
    });
  }

  get(route) {
    return this.request("GET", route);
  }

  post(route, body) {
    return this.request("POST", route, body);
  }

  patch(route, body) {
    return this.request("PATCH", route, body);
  }

  delete(route) {
    return this.request("DELETE", route);
  }
}

async function reservePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function waitForServer(baseUrl, child, getOutput) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API process exited early:\n${getOutput()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) {
        return;
      }
    } catch {
      // The server may not have bound its port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for the API:\n${getOutput()}`);
}

function startApiProcess(port, databaseUrl, runtimeDirectory, onOutput) {
  const child = spawn(
    process.execPath,
    [
      path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs"),
      path.resolve(__dirname, "..", "server.ts"),
    ],
    {
      cwd: runtimeDirectory,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        NODE_ENV: "test",
        PORT: String(port),
        SESSION_SECRET: "synthetic-private-hive-runtime-tests",
        FRONTEND_URL: "http://localhost:5173",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => onOutput(chunk.toString()));
  child.stderr.on("data", (chunk) => onOutput(chunk.toString()));
  return child;
}

async function register(client, username) {
  const response = await client.post("/api/auth/register", {
    username,
    email: `${username}@example.invalid`,
    password: "synthetic-test-password",
  });
  assert.equal(response.status, 201, `register ${username}: ${response.body.message}`);
  return response.body.user;
}

async function createHive(client, name, isPrivate) {
  const response = await client.post("/api/hives", {
    name,
    description: `Synthetic visibility test hive: ${name}`,
    isPrivate,
  });
  assert.equal(response.status, 201, `create hive ${name}: ${response.body.message}`);
  return response.body.hive;
}

async function createHivePost(client, hiveId, content, imageBytes) {
  let body = { caption: content };
  if (imageBytes) {
    body = new FormData();
    body.set("caption", content);
    body.set(
      "image",
      new Blob([imageBytes], { type: "image/png" }),
      "synthetic.png",
    );
  }
  const response = await client.post(`/api/hives/${hiveId}/posts`, body);
  assert.equal(response.status, 201, `create post: ${response.body.message}`);
  return response.body.post;
}

function assertImageResponse(response, expectedBytes = TEST_PNG_BYTES) {
  assert.equal(response.status, 200);
  assert.match(response.headers["content-type"] || "", /^image\/png/);
  assert.deepEqual(response.body, expectedBytes);
}

function uploadForm(fields, files) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.set(name, value);
  }
  for (const [name, filename] of Object.entries(files)) {
    form.set(
      name,
      new Blob([TEST_PNG_BYTES], { type: "image/png" }),
      filename,
    );
  }
  return form;
}

async function requestAndApproveMembership(ownerClient, requesterClient, hiveId, requesterId) {
  const request = await requesterClient.post(`/api/hives/${hiveId}/join`, {});
  assert.equal(request.status, 202, "private Hive membership should be pending");

  const requests = await ownerClient.get(`/api/hives/${hiveId}/follow-requests`);
  assert.equal(requests.status, 200);
  const match = requests.body.requests.find(
    (item) => item.requesterUserId === requesterId,
  );
  assert.ok(match, "owner should see the synthetic membership request");
  const approval = await ownerClient.post(
    `/api/hives/${hiveId}/follow-requests/${match.id}/approve`,
    {},
  );
  assert.equal(approval.status, 200, "owner should approve membership");
}

test("private Hive posts and comments respect visibility boundaries", async (t) => {
  const configuredUrl = getLocalDatabaseUrl();
  const databaseName = `hive_visibility_test_${process.pid}_${Date.now()}`;
  const adminClient = new Client({ connectionString: configuredUrl.toString() });
  let databaseCreated = false;
  let testDatabaseClient;
  let apiProcess;
  let apiOutput = "";
  let testDatabaseUrl;
  let temporaryRuntimeDirectory;

  try {
    await adminClient.connect();
    await adminClient.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;

    const isolatedUrl = new URL(configuredUrl);
    isolatedUrl.pathname = `/${databaseName}`;
    testDatabaseUrl = isolatedUrl.toString();

    testDatabaseClient = new Client({ connectionString: testDatabaseUrl });
    await testDatabaseClient.connect();
    const tablesBeforeInitialization = await testDatabaseClient.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = current_schema()",
    );
    assert.equal(
      tablesBeforeInitialization.rowCount,
      0,
      "test database should be empty before backend initialization",
    );
    const port = await reservePort();
    const baseUrl = `http://localhost:${port}`;
    temporaryRuntimeDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), `hive-private-image-${process.pid}-`),
    );
    apiProcess = startApiProcess(
      port,
      testDatabaseUrl,
      temporaryRuntimeDirectory,
      (output) => {
        apiOutput += output;
      },
    );
    await waitForServer(baseUrl, apiProcess, () => apiOutput);

    await t.test("initializes Hive schema from an empty database", async () => {
      const hivesTable = await testDatabaseClient.query(
        "SELECT to_regclass('public.hives') AS table_name",
      );
      assert.equal(hivesTable.rows[0].table_name, "hives");

      const postsHiveForeignKey = await testDatabaseClient.query(
        `SELECT conname
         FROM pg_constraint
         WHERE conrelid = 'public.posts'::regclass
           AND conname = 'posts_hive_id_fkey'`,
      );
      assert.equal(postsHiveForeignKey.rowCount, 1);
    });

    const ownerClient = new ApiClient(baseUrl);
    const memberClient = new ApiClient(baseUrl);
    const pendingClient = new ApiClient(baseUrl);
    const outsiderClient = new ApiClient(baseUrl);
    const formerClient = new ApiClient(baseUrl);
    const publicAuthorClient = new ApiClient(baseUrl);
    const profileOwnerClient = new ApiClient(baseUrl);
    const profileFollowerClient = new ApiClient(baseUrl);
    const anonymousClient = new ApiClient(baseUrl);

    const owner = await register(ownerClient, `owner_${process.pid}`);
    await t.test("sessions persist across restart and support login and logout", async () => {
      const beforeRestart = await ownerClient.get("/api/auth/me");
      assert.equal(beforeRestart.status, 200);
      assert.equal(beforeRestart.body.user.id, owner.id);

      const previousProcess = apiProcess;
      const previousProcessExit = once(previousProcess, "exit");
      previousProcess.kill();
      await previousProcessExit;

      apiOutput = "";
      apiProcess = startApiProcess(
        port,
        testDatabaseUrl,
        temporaryRuntimeDirectory,
        (output) => {
          apiOutput += output;
        },
      );
      await waitForServer(baseUrl, apiProcess, () => apiOutput);

      const afterRestart = await ownerClient.get("/api/auth/me");
      assert.equal(afterRestart.status, 200);
      assert.equal(afterRestart.body.user.id, owner.id);

      const loginClient = new ApiClient(baseUrl);
      const login = await loginClient.post("/api/auth/login", {
        identity: owner.username,
        password: "synthetic-test-password",
      });
      assert.equal(login.status, 200);
      assert.equal(login.body.user.id, owner.id);

      const logout = await loginClient.post("/api/auth/logout", {});
      assert.equal(logout.status, 200);
      const afterLogout = await loginClient.get("/api/auth/me");
      assert.equal(afterLogout.status, 200);
      assert.equal(afterLogout.body.user, null);
    });

    await t.test("usernames are unique regardless of case", async () => {
      const username = `CaseUser${process.pid}`;
      const lowerUsername = username.toLowerCase();
      const usernameClient = new ApiClient(baseUrl);
      const caseUser = await register(usernameClient, username);

      const duplicateRegistrationClient = new ApiClient(baseUrl);
      const duplicateRegistration = await duplicateRegistrationClient.post(
        "/api/auth/register",
        {
          username: lowerUsername,
          email: `duplicate_${process.pid}@example.invalid`,
          password: "synthetic-test-password",
        },
      );
      assert.equal(duplicateRegistration.status, 409);

      const lowercaseProfile = await anonymousClient.get(
        `/api/profile/${lowerUsername}`,
      );
      assert.equal(lowercaseProfile.status, 200);
      assert.equal(lowercaseProfile.body.user.username, username);

      const loginClient = new ApiClient(baseUrl);
      const login = await loginClient.post("/api/auth/login", {
        identity: lowerUsername,
        password: "synthetic-test-password",
      });
      assert.equal(login.status, 200);
      assert.equal(login.body.user.id, caseUser.id);

      const changeOwnCapitalization = await usernameClient.patch(
        "/api/profile/settings",
        { username: username.toUpperCase() },
      );
      assert.equal(changeOwnCapitalization.status, 200);
      assert.equal(
        changeOwnCapitalization.body.user.username,
        username.toUpperCase(),
      );

      const profileAfterCapitalizationChange = await anonymousClient.get(
        `/api/profile/${lowerUsername}`,
      );
      assert.equal(profileAfterCapitalizationChange.status, 200);
      assert.equal(
        profileAfterCapitalizationChange.body.user.username,
        username.toUpperCase(),
      );

      const otherUserClient = new ApiClient(baseUrl);
      await register(otherUserClient, `OtherUser${process.pid}`);
      const conflictingUsernameChange = await otherUserClient.patch(
        "/api/profile/settings",
        { username: lowerUsername },
      );
      assert.equal(conflictingUsernameChange.status, 409);

      await assert.rejects(
        testDatabaseClient.query(
          `INSERT INTO users (username, email, password_hash, display_name)
           VALUES ($1, $2, $3, $1)`,
          [
            lowerUsername,
            `direct_${process.pid}@example.invalid`,
            "synthetic-test-hash",
          ],
        ),
        (error) =>
          error.code === "23505" &&
          error.constraint === "users_username_lower_unique_idx",
      );
    });

    const authorDisplayName = `Synthetic Owner ${process.pid}`;
    const authorAvatarUrl = "/uploads/users/synthetic-owner.png";
    await testDatabaseClient.query(
      "UPDATE users SET display_name = $2, avatar_url = $3 WHERE id = $1",
      [owner.id, authorDisplayName, authorAvatarUrl],
    );
    const member = await register(memberClient, `member_${process.pid}`);
    const pending = await register(pendingClient, `pending_${process.pid}`);
    const outsider = await register(outsiderClient, `outsider_${process.pid}`);
    const former = await register(formerClient, `former_${process.pid}`);
    const publicAuthor = await register(publicAuthorClient, `public_${process.pid}`);
    const profileOwner = await register(profileOwnerClient, `profile_${process.pid}`);
    const profileFollower = await register(
      profileFollowerClient,
      `follower_${process.pid}`,
    );

    const privateHive = await createHive(
      ownerClient,
      `Private Runtime ${process.pid}`,
      true,
    );
    const privatePost = await createHivePost(
      ownerClient,
      privateHive.id,
      "synthetic private Hive post",
      TEST_PNG_BYTES,
    );
    await t.test("new Hive posts return their author's display details", async () => {
      assert.equal(privatePost.authorUsername, owner.username);
      assert.equal(privatePost.authorDisplayName, authorDisplayName);
      assert.equal(privatePost.authorAvatarUrl, authorAvatarUrl);
      assert.equal(privatePost.userId, owner.id);

      const hivePosts = await ownerClient.get(
        `/api/hives/${privateHive.id}/posts`,
      );
      assert.equal(hivePosts.status, 200);
      const listedPost = hivePosts.body.posts.find(
        (post) => post.id === privatePost.id,
      );
      assert.ok(listedPost, "created post should appear in the Hive post list");
      assert.equal(listedPost.authorUsername, privatePost.authorUsername);
      assert.equal(listedPost.authorDisplayName, privatePost.authorDisplayName);
      assert.equal(listedPost.authorAvatarUrl, privatePost.authorAvatarUrl);
      assert.equal(listedPost.likeCount, privatePost.likeCount);
      assert.equal(listedPost.dislikeCount, privatePost.dislikeCount);
      assert.equal(listedPost.userVote, privatePost.userVote);
    });

    await requestAndApproveMembership(
      ownerClient,
      memberClient,
      privateHive.id,
      member.id,
    );
    await requestAndApproveMembership(
      ownerClient,
      formerClient,
      privateHive.id,
      former.id,
    );

    const memberCommentResponse = await memberClient.post(
      `/api/posts/${privatePost.id}/comments`,
      { content: "synthetic approved-member comment" },
    );
    assert.equal(memberCommentResponse.status, 201);
    const memberComment = memberCommentResponse.body.comment;

    const formerCommentResponse = await formerClient.post(
      `/api/posts/${privatePost.id}/comments`,
      { content: "synthetic former-member comment" },
    );
    assert.equal(formerCommentResponse.status, 201);
    const formerComment = formerCommentResponse.body.comment;

    const pendingRequest = await pendingClient.post(
      `/api/hives/${privateHive.id}/join`,
      {},
    );
    assert.equal(pendingRequest.status, 202);

    await t.test("deleting a comment preserves nested replies", async () => {
      const parentResponse = await ownerClient.post(
        `/api/posts/${privatePost.id}/comments`,
        { content: "synthetic parent comment" },
      );
      assert.equal(parentResponse.status, 201);
      const parent = parentResponse.body.comment;

      const childResponse = await memberClient.post(
        `/api/posts/${privatePost.id}/comments`,
        { content: "synthetic child reply", parentCommentId: parent.id },
      );
      assert.equal(childResponse.status, 201);
      const child = childResponse.body.comment;

      const grandchildResponse = await ownerClient.post(
        `/api/posts/${privatePost.id}/comments`,
        { content: "synthetic grandchild reply", parentCommentId: child.id },
      );
      assert.equal(grandchildResponse.status, 201);
      const grandchild = grandchildResponse.body.comment;

      const unauthorizedDelete = await memberClient.delete(
        `/api/posts/${privatePost.id}/comments/${parent.id}`,
      );
      assert.equal(unauthorizedDelete.status, 403);

      const deleteResponse = await ownerClient.delete(
        `/api/posts/${privatePost.id}/comments/${parent.id}`,
      );
      assert.equal(deleteResponse.status, 200);
      assert.equal(deleteResponse.body.comment.content, "[deleted]");
      assert.equal(deleteResponse.body.comment.isDeleted, true);

      const commentsResponse = await ownerClient.get(
        `/api/posts/${privatePost.id}/comments`,
      );
      assert.equal(commentsResponse.status, 200);
      const deletedParent = commentsResponse.body.comments.find(
        (comment) => comment.id === parent.id,
      );
      assert.ok(deletedParent, "deleted parent should remain in the tree");
      assert.equal(deletedParent.content, "[deleted]");
      assert.equal(deletedParent.isDeleted, true);
      assert.equal(deletedParent.replies.length, 1);
      assert.equal(deletedParent.replies[0].id, child.id);
      assert.equal(deletedParent.replies[0].content, "synthetic child reply");
      assert.equal(deletedParent.replies[0].isDeleted, false);
      assert.equal(deletedParent.replies[0].replies.length, 1);
      assert.equal(
        deletedParent.replies[0].replies[0].id,
        grandchild.id,
      );
      assert.equal(
        deletedParent.replies[0].replies[0].content,
        "synthetic grandchild reply",
      );
      assert.equal(deletedParent.replies[0].replies[0].isDeleted, false);
    });

    const privateHiveProfile = (client, username) =>
      client.get(`/api/profile/${encodeURIComponent(username)}`);

    await t.test("anonymous visitors cannot retrieve private post images", async () => {
      const response = await anonymousClient.requestResource(privatePost.imageUrl);
      assert.equal(response.status, 404);
      assert.equal(response.body.length, 0);
    });

    await t.test("non-members cannot retrieve private post images", async () => {
      const response = await outsiderClient.requestResource(privatePost.imageUrl);
      assert.equal(response.status, 404);
      assert.equal(response.body.length, 0);
    });

    await t.test("pending members cannot retrieve private post images", async () => {
      const response = await pendingClient.requestResource(privatePost.imageUrl);
      assert.equal(response.status, 404);
      assert.equal(response.body.length, 0);
    });

    await t.test("approved members and owners retrieve exact private image bytes", async () => {
      const memberImage = await memberClient.requestResource(privatePost.imageUrl);
      const ownerImage = await ownerClient.requestResource(privatePost.imageUrl);
      assertImageResponse(memberImage);
      assertImageResponse(ownerImage);
    });

    await t.test("GET, HEAD, conditional requests, and cache policy enforce access", async () => {
      const authorizedGet = await ownerClient.requestResource(
        privatePost.imageUrl,
      );
      assertImageResponse(authorizedGet);
      assert.match(authorizedGet.headers["cache-control"] || "", /private/);
      assert.match(authorizedGet.headers["cache-control"] || "", /no-store/);

      const authorizedHead = await memberClient.requestResource(
        privatePost.imageUrl,
        "HEAD",
      );
      assert.equal(authorizedHead.status, 200);
      assert.equal(authorizedHead.body.length, 0);
      assert.equal(
        Number(authorizedHead.headers["content-length"]),
        TEST_PNG_BYTES.length,
      );

      const deniedHead = await anonymousClient.requestResource(
        privatePost.imageUrl,
        "HEAD",
      );
      assert.equal(deniedHead.status, 404);
      assert.match(deniedHead.headers["cache-control"] || "", /no-store/);

      const conditionalHeaders = {};
      if (authorizedGet.headers.etag) {
        conditionalHeaders["if-none-match"] = authorizedGet.headers.etag;
      }
      if (authorizedGet.headers["last-modified"]) {
        conditionalHeaders["if-modified-since"] =
          authorizedGet.headers["last-modified"];
      }
      assert.ok(Object.keys(conditionalHeaders).length > 0);
      const deniedConditional = await anonymousClient.requestResource(
        privatePost.imageUrl,
        "GET",
        conditionalHeaders,
      );
      assert.equal(deniedConditional.status, 404);
      assert.equal(deniedConditional.body.length, 0);
    });

    await t.test("credentialed cross-origin image requests receive CORS headers", async () => {
      const response = await memberClient.requestResource(
        privatePost.imageUrl,
        "GET",
        { origin: "http://localhost:5173" },
      );
      assertImageResponse(response);
      assert.equal(
        response.headers["access-control-allow-origin"],
        "http://localhost:5173",
      );
      assert.equal(
        response.headers["access-control-allow-credentials"],
        "true",
      );
      assert.match(response.headers.vary || "", /Origin/i);
      assert.match(response.headers.vary || "", /Cookie/i);
    });

    await t.test("logged-out visitors cannot see private Hive profile activity", async () => {
      const ownerProfile = await privateHiveProfile(anonymousClient, owner.username);
      const memberProfile = await privateHiveProfile(anonymousClient, member.username);
      const postRequest = await anonymousClient.get(`/api/posts/${privatePost.id}`);
      const commentsRequest = await anonymousClient.get(
        `/api/posts/${privatePost.id}/comments`,
      );
      assert.equal(ownerProfile.status, 200);
      assert.equal(memberProfile.status, 200);
      assert.equal(profileHasPost(ownerProfile.body, privatePost.id), false);
      assert.equal(profileHasComment(memberProfile.body, memberComment.id), false);
      assert.equal(postRequest.status, 404);
      assert.equal(commentsRequest.status, 404);
    });

    await t.test("non-members cannot see private Hive profile activity", async () => {
      const ownerProfile = await privateHiveProfile(outsiderClient, owner.username);
      const memberProfile = await privateHiveProfile(outsiderClient, member.username);
      const postRequest = await outsiderClient.get(`/api/posts/${privatePost.id}`);
      const hivePostsRequest = await outsiderClient.get(
        `/api/hives/${privateHive.id}/posts`,
      );
      assert.equal(profileHasPost(ownerProfile.body, privatePost.id), false);
      assert.equal(profileHasComment(memberProfile.body, memberComment.id), false);
      assert.equal(postRequest.status, 404);
      assert.equal(hivePostsRequest.status, 403);
    });

    await t.test("pending membership requesters cannot see private Hive activity", async () => {
      const ownerProfile = await privateHiveProfile(pendingClient, owner.username);
      const memberProfile = await privateHiveProfile(pendingClient, member.username);
      const postRequest = await pendingClient.get(`/api/posts/${privatePost.id}`);
      assert.equal(profileHasPost(ownerProfile.body, privatePost.id), false);
      assert.equal(profileHasComment(memberProfile.body, memberComment.id), false);
      assert.equal(postRequest.status, 404);
    });

    await t.test("approved members and Hive owners can see private Hive activity", async () => {
      const ownerProfile = await privateHiveProfile(ownerClient, owner.username);
      const memberProfile = await privateHiveProfile(memberClient, member.username);
      const memberViewsPost = await memberClient.get(`/api/posts/${privatePost.id}`);
      const memberViewsOwnerProfile = await privateHiveProfile(
        memberClient,
        owner.username,
      );
      const ownerViewsComment = await privateHiveProfile(ownerClient, member.username);
      assert.equal(profileHasPost(ownerProfile.body, privatePost.id), true);
      assert.equal(profileHasComment(memberProfile.body, memberComment.id), true);
      assert.equal(memberViewsPost.status, 200);
      assert.equal(
        profileHasPost(memberViewsOwnerProfile.body, privatePost.id),
        true,
      );
      assert.equal(profileHasComment(ownerViewsComment.body, memberComment.id), true);
    });

    await t.test("former members lose private Hive access after leaving", async () => {
      const beforeLeave = await formerClient.requestResource(privatePost.imageUrl);
      assertImageResponse(beforeLeave);
      const leave = await formerClient.delete(`/api/hives/${privateHive.id}/join`);
      assert.equal(leave.status, 200);
      const afterLeave = await formerClient.requestResource(privatePost.imageUrl);
      const formerProfile = await privateHiveProfile(formerClient, former.username);
      const ownerProfile = await privateHiveProfile(formerClient, owner.username);
      const postRequest = await formerClient.get(`/api/posts/${privatePost.id}`);
      const hivePostsRequest = await formerClient.get(
        `/api/hives/${privateHive.id}/posts`,
      );
      assert.equal(profileHasComment(formerProfile.body, formerComment.id), false);
      assert.equal(profileHasPost(ownerProfile.body, privatePost.id), false);
      assert.equal(postRequest.status, 404);
      assert.equal(hivePostsRequest.status, 403);
      assert.equal(afterLeave.status, 404);
    });

    await t.test("members can save and retrieve private Hive posts", async () => {
      const initialStatus = await memberClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      const anonymousStatus = await anonymousClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      const inaccessibleStatus = await outsiderClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      assert.equal(initialStatus.status, 200);
      assert.equal(initialStatus.body.saved, false);
      assert.equal(anonymousStatus.status, 401);
      assert.equal(inaccessibleStatus.status, 404);

      const save = await memberClient.post(`/api/posts/${privatePost.id}/save`, {});
      assert.equal(save.status, 200);
      const savedStatus = await memberClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      assert.equal(savedStatus.status, 200);
      assert.equal(savedStatus.body.saved, true);
      const saved = await memberClient.get("/api/profile/me/saved");
      assert.equal(saved.status, 200);
      assert.ok(saved.body.posts.some((post) => post.id === privatePost.id));
    });

    await t.test("members lose saved private-Hive posts after leaving", async () => {
      const leave = await memberClient.delete(`/api/hives/${privateHive.id}/join`);
      assert.equal(leave.status, 200);
      const image = await memberClient.requestResource(privatePost.imageUrl);
      const savedStatus = await memberClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      const saved = await memberClient.get("/api/profile/me/saved");
      assert.equal(image.status, 404);
      assert.equal(savedStatus.status, 404);
      assert.equal(saved.status, 200);
      assert.equal(saved.body.posts.some((post) => post.id === privatePost.id), false);
      const bookmark = await testDatabaseClient.query(
        `SELECT EXISTS (
           SELECT 1 FROM saved_posts WHERE user_id = $1 AND post_id = $2
         ) AS exists`,
        [member.id, privatePost.id],
      );
      assert.equal(bookmark.rows[0].exists, true);
    });

    await t.test("pending membership does not restore saved-post access", async () => {
      const request = await memberClient.post(
        `/api/hives/${privateHive.id}/join`,
        {},
      );
      assert.equal(request.status, 202);
      const image = await memberClient.requestResource(privatePost.imageUrl);
      const savedStatus = await memberClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      const saved = await memberClient.get("/api/profile/me/saved");
      assert.equal(image.status, 404);
      assert.equal(savedStatus.status, 404);
      assert.equal(saved.status, 200);
      assert.equal(saved.body.posts.some((post) => post.id === privatePost.id), false);
    });

    await t.test("approved rejoining restores previously saved private posts", async () => {
      await requestAndApproveMembership(
        ownerClient,
        memberClient,
        privateHive.id,
        member.id,
      );
      const saved = await memberClient.get("/api/profile/me/saved");
      const savedStatus = await memberClient.get(
        `/api/posts/${privatePost.id}/save`,
      );
      const image = await memberClient.requestResource(privatePost.imageUrl);
      assert.equal(saved.status, 200);
      assert.equal(savedStatus.status, 200);
      assert.equal(savedStatus.body.saved, true);
      assert.ok(saved.body.posts.some((post) => post.id === privatePost.id));
      assertImageResponse(image);
    });

    await t.test("Hive owners retain access to saved private-Hive posts", async () => {
      const save = await ownerClient.post(`/api/posts/${privatePost.id}/save`, {});
      assert.equal(save.status, 200);
      const saved = await ownerClient.get("/api/profile/me/saved");
      assert.equal(saved.status, 200);
      assert.ok(saved.body.posts.some((post) => post.id === privatePost.id));
    });

    const publicHive = await createHive(
      ownerClient,
      `Public Runtime ${process.pid}`,
      false,
    );
    const publicHivePost = await createHivePost(
      ownerClient,
      publicHive.id,
      "synthetic public Hive post",
      TEST_PNG_BYTES,
    );
    const publicHiveCommentResponse = await publicAuthorClient.post(
      `/api/posts/${publicHivePost.id}/comments`,
      { content: "synthetic public Hive comment" },
    );
    assert.equal(publicHiveCommentResponse.status, 201);

    const uploadsDirectory = path.join(temporaryRuntimeDirectory, "uploads");
    const postUploadsDirectory = path.join(uploadsDirectory, "posts");
    const userUploadsDirectory = path.join(uploadsDirectory, "users");
    const hiveUploadsDirectory = path.join(uploadsDirectory, "hives");
    const nonHiveImageName = `non-hive-${process.pid}.png`;
    const profileAvatarName = `profile-avatar-${process.pid}.png`;
    const profileBannerName = `profile-banner-${process.pid}.png`;
    const hiveBannerName = `hive-banner-${process.pid}.png`;
    const orphanImageName = `orphan-${process.pid}.png`;
    const outsideSecretName = `outside-secret-${process.pid}.txt`;

    await t.test("unauthenticated upload routes reject requests without writing files", async () => {
      const before = {
        posts: fs.readdirSync(postUploadsDirectory).sort(),
        users: fs.readdirSync(userUploadsDirectory).sort(),
        hives: fs.readdirSync(hiveUploadsDirectory).sort(),
      };
      const profileForm = uploadForm(
        {},
        {
          avatarImage: "anonymous-avatar.png",
          bannerImage: "anonymous-profile-banner.png",
        },
      );
      const requests = [
        anonymousClient.post(
          `/api/hives/${privateHive.id}/posts`,
          uploadForm(
            { caption: "anonymous upload" },
            { image: "anonymous-hive-post.png" },
          ),
        ),
        anonymousClient.post(
          "/api/posts",
          uploadForm(
            { hiveId: String(privateHive.id), caption: "anonymous upload" },
            { image: "anonymous-post.png" },
          ),
        ),
        anonymousClient.post(
          "/api/hives",
          uploadForm(
            { name: "Anonymous Upload Hive", description: "Synthetic test" },
            { bannerImage: "anonymous-hive-banner.png" },
          ),
        ),
        anonymousClient.patch("/api/profile/settings", profileForm),
      ];

      for (const request of requests) {
        assert.equal((await request).status, 401);
      }
      assert.deepEqual(fs.readdirSync(postUploadsDirectory).sort(), before.posts);
      assert.deepEqual(fs.readdirSync(userUploadsDirectory).sort(), before.users);
      assert.deepEqual(fs.readdirSync(hiveUploadsDirectory).sort(), before.hives);
    });

    await t.test("rejected post uploads are removed after authorization or validation failures", async () => {
      const before = fs.readdirSync(postUploadsDirectory).sort();
      const hivePost = await outsiderClient.post(
        `/api/hives/${privateHive.id}/posts`,
        uploadForm(
          { caption: "unauthorized private upload" },
          { image: "unauthorized-hive-post.png" },
        ),
      );
      assert.equal(hivePost.status, 403);

      const generalPost = await outsiderClient.post(
        "/api/posts",
        uploadForm(
          { hiveId: String(privateHive.id), caption: "unauthorized upload" },
          { image: "unauthorized-post.png" },
        ),
      );
      assert.equal(generalPost.status, 403);

      const invalidPost = await ownerClient.post(
        `/api/hives/${privateHive.id}/posts`,
        uploadForm({}, { image: "invalid-post.png" }),
      );
      assert.equal(invalidPost.status, 400);
      assert.deepEqual(fs.readdirSync(postUploadsDirectory).sort(), before);

      const usersBefore = fs.readdirSync(userUploadsDirectory).sort();
      const invalidProfile = await profileOwnerClient.patch(
        "/api/profile/settings",
        uploadForm(
          { isPrivate: "invalid" },
          {
            avatarImage: "invalid-avatar.png",
            bannerImage: "invalid-profile-banner.png",
          },
        ),
      );
      assert.equal(invalidProfile.status, 400);
      assert.deepEqual(fs.readdirSync(userUploadsDirectory).sort(), usersBefore);

      const hivesBefore = fs.readdirSync(hiveUploadsDirectory).sort();
      const invalidHive = await ownerClient.post(
        "/api/hives",
        uploadForm(
          { name: "Invalid Upload Hive" },
          { bannerImage: "invalid-hive-banner.png" },
        ),
      );
      assert.equal(invalidHive.status, 400);
      const duplicateHive = await ownerClient.post(
        "/api/hives",
        uploadForm(
          {
            name: `Private Runtime ${process.pid}`,
            description: "Synthetic duplicate upload test",
          },
          { bannerImage: "duplicate-hive-banner.png" },
        ),
      );
      assert.equal(duplicateHive.status, 409);
      assert.deepEqual(fs.readdirSync(hiveUploadsDirectory).sort(), hivesBefore);
    });

    await t.test("legitimate profile, Hive, and post uploads remain stored", async () => {
      const profileResponse = await profileOwnerClient.patch(
        "/api/profile/settings",
        uploadForm(
          {},
          {
            avatarImage: "legitimate-avatar.png",
            bannerImage: "legitimate-profile-banner.png",
          },
        ),
      );
      assert.equal(profileResponse.status, 200);
      for (const imageUrl of [
        profileResponse.body.user.avatarUrl,
        profileResponse.body.user.bannerUrl,
      ]) {
        assert.ok(imageUrl);
        assert.equal(
          fs.existsSync(path.join(userUploadsDirectory, path.basename(imageUrl))),
          true,
        );
      }

      const hiveResponse = await ownerClient.post(
        "/api/hives",
        uploadForm(
          {
            name: `Upload Runtime ${process.pid}`,
            description: "Synthetic upload test",
          },
          { bannerImage: "legitimate-hive-banner.png" },
        ),
      );
      assert.equal(hiveResponse.status, 201);
      assert.ok(
        fs.existsSync(
          path.join(
            hiveUploadsDirectory,
            path.basename(hiveResponse.body.hive.bannerImage),
          ),
        ),
      );

      const postResponse = await ownerClient.post(
        "/api/posts",
        uploadForm(
          {
            hiveId: String(publicHive.id),
            caption: "legitimate uploaded post",
          },
          { image: "legitimate-post.png" },
        ),
      );
      assert.equal(postResponse.status, 201);
      assert.ok(
        fs.existsSync(
          path.join(
            postUploadsDirectory,
            path.basename(postResponse.body.post.imageUrl),
          ),
        ),
      );
      assert.equal(
        fs.existsSync(
          path.join(postUploadsDirectory, path.basename(privatePost.imageUrl)),
        ),
        true,
      );
    });

    fs.writeFileSync(path.join(postUploadsDirectory, nonHiveImageName), TEST_PNG_BYTES);
    fs.writeFileSync(path.join(postUploadsDirectory, orphanImageName), TEST_PNG_BYTES);
    fs.writeFileSync(path.join(userUploadsDirectory, profileAvatarName), TEST_PNG_BYTES);
    fs.writeFileSync(path.join(userUploadsDirectory, profileBannerName), TEST_PNG_BYTES);
    fs.writeFileSync(path.join(hiveUploadsDirectory, hiveBannerName), TEST_PNG_BYTES);
    fs.writeFileSync(
      path.join(temporaryRuntimeDirectory, outsideSecretName),
      "synthetic path traversal sentinel",
    );
    await testDatabaseClient.query(
      `UPDATE users SET avatar_url = $1, banner_url = $2 WHERE id = $3`,
      [
        `/uploads/users/${profileAvatarName}`,
        `/uploads/users/${profileBannerName}`,
        profileOwner.id,
      ],
    );
    await testDatabaseClient.query(
      `UPDATE hives SET banner_image = $1 WHERE id = $2`,
      [`/uploads/hives/${hiveBannerName}`, privateHive.id],
    );

    const nonHivePostResult = await testDatabaseClient.query(
      `INSERT INTO posts (user_id, title, content, community, image_url)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        publicAuthor.id,
        "synthetic non-Hive post",
        "synthetic non-Hive post",
        "general",
        `/uploads/posts/${nonHiveImageName}`,
      ],
    );
    const nonHivePostId = nonHivePostResult.rows[0].id;
    const nonHiveCommentResponse = await publicAuthorClient.post(
      `/api/posts/${nonHivePostId}/comments`,
      { content: "synthetic non-Hive comment" },
    );
    assert.equal(nonHiveCommentResponse.status, 201);

    await t.test("saved public-Hive and non-Hive posts remain accessible", async () => {
      const initialPublicStatus = await outsiderClient.get(
        `/api/posts/${publicHivePost.id}/save`,
      );
      assert.equal(initialPublicStatus.status, 200);
      assert.equal(initialPublicStatus.body.saved, false);

      const publicSave = await outsiderClient.post(
        `/api/posts/${publicHivePost.id}/save`,
        {},
      );
      const nonHiveSave = await outsiderClient.post(
        `/api/posts/${nonHivePostId}/save`,
        {},
      );
      assert.equal(publicSave.status, 200);
      assert.equal(nonHiveSave.status, 200);
      const savedStatus = await outsiderClient.get(
        `/api/posts/${publicHivePost.id}/save`,
      );
      assert.equal(savedStatus.status, 200);
      assert.equal(savedStatus.body.saved, true);

      const unsave = await outsiderClient.delete(
        `/api/posts/${publicHivePost.id}/save`,
      );
      assert.equal(unsave.status, 200);
      assert.equal(unsave.body.saved, false);
      const unsavedStatus = await outsiderClient.get(
        `/api/posts/${publicHivePost.id}/save`,
      );
      assert.equal(unsavedStatus.status, 200);
      assert.equal(unsavedStatus.body.saved, false);
      const resave = await outsiderClient.post(
        `/api/posts/${publicHivePost.id}/save`,
        {},
      );
      assert.equal(resave.status, 200);
      const saved = await outsiderClient.get("/api/profile/me/saved");
      assert.equal(saved.status, 200);
      assert.ok(saved.body.posts.some((post) => post.id === publicHivePost.id));
      assert.ok(saved.body.posts.some((post) => post.id === nonHivePostId));
    });

    await t.test("public Hive and non-Hive posts/comments remain accessible", async () => {
      const publicHivePosts = await anonymousClient.get(
        `/api/hives/${publicHive.id}/posts`,
      );
      const publicHivePostRequest = await anonymousClient.get(
        `/api/posts/${publicHivePost.id}`,
      );
      const nonHivePostRequest = await anonymousClient.get(
        `/api/posts/${nonHivePostId}`,
      );
      const nonHiveCommentsRequest = await anonymousClient.get(
        `/api/posts/${nonHivePostId}/comments`,
      );
      const authorProfile = await privateHiveProfile(
        anonymousClient,
        publicAuthor.username,
      );
      assert.equal(publicHivePosts.status, 200);
      assert.ok(publicHivePosts.body.posts.some((post) => post.id === publicHivePost.id));
      assert.equal(publicHivePostRequest.status, 200);
      assert.equal(nonHivePostRequest.status, 200);
      assert.equal(nonHiveCommentsRequest.status, 200);
      assert.ok(profileHasPost(authorProfile.body, nonHivePostId));
      assert.ok(
        profileHasComment(
          authorProfile.body,
          nonHiveCommentResponse.body.comment.id,
        ),
      );
      assert.ok(
        profileHasComment(
          authorProfile.body,
          publicHiveCommentResponse.body.comment.id,
        ),
      );
    });

    await t.test("public-Hive and non-Hive images return their stored bytes", async () => {
      const publicHiveImage = await anonymousClient.requestResource(
        publicHivePost.imageUrl,
      );
      const nonHiveImage = await anonymousClient.requestResource(
        `/uploads/posts/${nonHiveImageName}`,
      );
      assertImageResponse(publicHiveImage);
      assertImageResponse(nonHiveImage);
    });

    await t.test("profile and Hive banner images remain publicly accessible", async () => {
      const avatar = await anonymousClient.requestResource(
        `/uploads/users/${profileAvatarName}`,
      );
      const profileBanner = await anonymousClient.requestResource(
        `/uploads/users/${profileBannerName}`,
      );
      const hiveBanner = await anonymousClient.requestResource(
        `/uploads/hives/${hiveBannerName}`,
      );
      assertImageResponse(avatar);
      assertImageResponse(profileBanner);
      assertImageResponse(hiveBanner);
    });

    await t.test("changing a public Hive to private restricts its existing content", async () => {
      const before = await privateHiveProfile(outsiderClient, owner.username);
      const commenterBefore = await privateHiveProfile(
        outsiderClient,
        publicAuthor.username,
      );
      assert.ok(profileHasPost(before.body, publicHivePost.id));
      assert.ok(
        profileHasComment(
          commenterBefore.body,
          publicHiveCommentResponse.body.comment.id,
        ),
      );
      const saveAsOwner = await ownerClient.post(
        `/api/posts/${publicHivePost.id}/save`,
        {},
      );
      assert.equal(saveAsOwner.status, 200);
      const changePrivacy = await ownerClient.patch(
        `/api/hives/${publicHive.id}/privacy`,
        { isPrivate: true },
      );
      assert.equal(changePrivacy.status, 200);
      const after = await privateHiveProfile(outsiderClient, owner.username);
      const commenterAfter = await privateHiveProfile(
        outsiderClient,
        publicAuthor.username,
      );
      const outsiderPost = await outsiderClient.get(
        `/api/posts/${publicHivePost.id}`,
      );
      const ownerPost = await ownerClient.get(`/api/posts/${publicHivePost.id}`);
      const outsiderImage = await outsiderClient.requestResource(
        publicHivePost.imageUrl,
      );
      const ownerImage = await ownerClient.requestResource(
        publicHivePost.imageUrl,
      );
      const outsiderSaved = await outsiderClient.get("/api/profile/me/saved");
      const ownerSaved = await ownerClient.get("/api/profile/me/saved");
      assert.equal(profileHasPost(after.body, publicHivePost.id), false);
      assert.equal(
        profileHasComment(
          commenterAfter.body,
          publicHiveCommentResponse.body.comment.id,
        ),
        false,
      );
      assert.equal(outsiderPost.status, 404);
      assert.equal(ownerPost.status, 200);
      assert.equal(outsiderImage.status, 404);
      assertImageResponse(ownerImage);
      assert.equal(outsiderSaved.status, 200);
      assert.equal(
        outsiderSaved.body.posts.some((post) => post.id === publicHivePost.id),
        false,
      );
      assert.ok(outsiderSaved.body.posts.some((post) => post.id === nonHivePostId));
      assert.equal(ownerSaved.status, 200);
      assert.ok(ownerSaved.body.posts.some((post) => post.id === publicHivePost.id));
    });

    await t.test("pending membership does not restore saved public-Hive posts", async () => {
      const request = await outsiderClient.post(
        `/api/hives/${publicHive.id}/join`,
        {},
      );
      assert.equal(request.status, 202);
      const saved = await outsiderClient.get("/api/profile/me/saved");
      assert.equal(saved.status, 200);
      assert.equal(saved.body.posts.some((post) => post.id === publicHivePost.id), false);
      assert.ok(saved.body.posts.some((post) => post.id === nonHivePostId));
    });

    await t.test("orphaned and missing post images return 404", async () => {
      const orphan = await ownerClient.requestResource(
        `/uploads/posts/${orphanImageName}`,
      );
      assert.equal(orphan.status, 404);
      assert.equal(orphan.body.length, 0);

      const missingImageName = `missing-${process.pid}.png`;
      await testDatabaseClient.query(
        `INSERT INTO posts (user_id, title, content, community, image_url)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          publicAuthor.id,
          "synthetic post with missing image",
          "synthetic post with missing image",
          "general",
          `/uploads/posts/${missingImageName}`,
        ],
      );
      const missing = await anonymousClient.requestResource(
        `/uploads/posts/${missingImageName}`,
      );
      assert.equal(missing.status, 404);
      assert.equal(missing.body.length, 0);
    });

    await t.test("encoded traversal paths cannot escape the post-image root", async () => {
      const secretPath = path.join(temporaryRuntimeDirectory, outsideSecretName);
      const traversalRoutes = [
        `/uploads/posts/..%2f..%2f${outsideSecretName}`,
        `/uploads/posts/%2e%2e%5c..%5c${outsideSecretName}`,
        `/uploads/posts/%252e%252e%252f..%252f${outsideSecretName}`,
      ];
      for (const route of traversalRoutes) {
        const response = await ownerClient.requestResource(route);
        assert.ok(
          response.status === 400 || response.status === 404,
          `${route} should be rejected`,
        );
        assert.notDeepEqual(
          response.body,
          fs.readFileSync(secretPath),
          "a traversal response must not contain the outside sentinel",
        );
      }
    });

    await t.test("post-image symlinks cannot escape the upload root", async (symlinkTest) => {
      const symlinkName = `escape-${process.pid}.png`;
      const symlinkPath = path.join(postUploadsDirectory, symlinkName);
      const outsidePath = path.join(temporaryRuntimeDirectory, outsideSecretName);
      try {
        fs.symlinkSync(outsidePath, symlinkPath, "file");
      } catch {
        try {
          fs.symlinkSync(userUploadsDirectory, symlinkPath, "junction");
        } catch (junctionError) {
          if (
            junctionError &&
            ["EPERM", "EACCES", "ENOTSUP"].includes(junctionError.code)
          ) {
            symlinkTest.skip(
              `Symlink creation is unavailable: ${junctionError.code}`,
            );
            return;
          }
          throw junctionError;
        }
      }

      await testDatabaseClient.query(
        `INSERT INTO posts (user_id, title, content, community, image_url)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          publicAuthor.id,
          "synthetic symlink image post",
          "synthetic symlink image post",
          "general",
          `/uploads/posts/${symlinkName}`,
        ],
      );
      const response = await publicAuthorClient.requestResource(
        `/uploads/posts/${symlinkName}`,
      );
      assert.equal(response.status, 404);
      assert.equal(response.body.length, 0);
    });

    await t.test("database failures return a generic image error", async () => {
      await testDatabaseClient.query(
        "ALTER TABLE posts RENAME TO posts_visibility_test_unavailable",
      );
      try {
        const response = await ownerClient.requestResource(privatePost.imageUrl);
        assert.equal(response.status, 500);
        assert.deepEqual(JSON.parse(response.body.toString()), {
          message: "Something went wrong!",
        });
      } finally {
        await testDatabaseClient.query(
          "ALTER TABLE posts_visibility_test_unavailable RENAME TO posts",
        );
      }
    });

    await t.test("existing profile privacy restrictions continue working", async () => {
      const privateProfilePostResult = await testDatabaseClient.query(
        `INSERT INTO posts (user_id, title, content, community)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [
          profileOwner.id,
          "synthetic private-profile post",
          "synthetic private-profile post",
          "general",
        ],
      );
      const privateProfilePostId = privateProfilePostResult.rows[0].id;
      const privateProfileCommentResponse = await profileOwnerClient.post(
        `/api/posts/${nonHivePostId}/comments`,
        { content: "synthetic private-profile comment" },
      );
      assert.equal(privateProfileCommentResponse.status, 201);
      const privateProfileCommentId =
        privateProfileCommentResponse.body.comment.id;
      const setPrivate = await profileOwnerClient.patch("/api/profile/settings", {
        isPrivate: true,
      });
      assert.equal(setPrivate.status, 200);

      const outsiderView = await privateHiveProfile(
        outsiderClient,
        profileOwner.username,
      );
      const pendingView = await privateHiveProfile(
        profileFollowerClient,
        profileOwner.username,
      );
      assert.equal(outsiderView.body.isLimitedProfile, true);
      assert.equal(pendingView.body.isLimitedProfile, true);
      assert.equal(profileHasPost(outsiderView.body, privateProfilePostId), false);
      assert.equal(profileHasPost(pendingView.body, privateProfilePostId), false);
      assert.equal(profileHasComment(outsiderView.body, privateProfileCommentId), false);
      assert.equal(profileHasComment(pendingView.body, privateProfileCommentId), false);

      const followRequest = await profileFollowerClient.post(
        `/api/profile/${encodeURIComponent(profileOwner.username)}/follow`,
        {},
      );
      assert.equal(followRequest.status, 202);
      const requests = await profileOwnerClient.get("/api/profile/follow-requests");
      const match = requests.body.requests.find(
        (request) => request.requesterId === profileFollower.id,
      );
      assert.ok(match, "private profile owner should receive the follow request");
      const approved = await profileOwnerClient.post(
        `/api/profile/follow-requests/${match.id}/approve`,
        {},
      );
      assert.equal(approved.status, 200);
      const followerView = await privateHiveProfile(
        profileFollowerClient,
        profileOwner.username,
      );
      assert.equal(followerView.body.isLimitedProfile, false);
      assert.ok(profileHasPost(followerView.body, privateProfilePostId));
      assert.ok(profileHasComment(followerView.body, privateProfileCommentId));
    });

    await t.test("authors can delete private-Hive posts without allowing others to delete them", async () => {
      const deniedPrivateDelete = await outsiderClient.delete(
        `/api/posts/${privatePost.id}`,
      );
      assert.equal(deniedPrivateDelete.status, 404);
      const privatePostStillExists = await testDatabaseClient.query(
        "SELECT id FROM posts WHERE id = $1",
        [privatePost.id],
      );
      assert.equal(privatePostStillExists.rowCount, 1);

      const ownerPrivateDelete = await ownerClient.delete(
        `/api/posts/${privatePost.id}`,
      );
      assert.equal(ownerPrivateDelete.status, 200);

      const memberPost = await createHivePost(
        memberClient,
        privateHive.id,
        "synthetic member-authored private Hive post",
      );
      const deniedMemberDelete = await outsiderClient.delete(
        `/api/posts/${memberPost.id}`,
      );
      assert.equal(deniedMemberDelete.status, 404);
      const memberPostStillExists = await testDatabaseClient.query(
        "SELECT id FROM posts WHERE id = $1",
        [memberPost.id],
      );
      assert.equal(memberPostStillExists.rowCount, 1);

      const memberDelete = await memberClient.delete(
        `/api/posts/${memberPost.id}`,
      );
      assert.equal(memberDelete.status, 200);

      const deleteTestHive = await createHive(
        ownerClient,
        `Delete Runtime ${process.pid}`,
        false,
      );
      const publicDeletePost = await createHivePost(
        ownerClient,
        deleteTestHive.id,
        "synthetic public post for deletion",
      );
      const deniedPublicDelete = await outsiderClient.delete(
        `/api/posts/${publicDeletePost.id}`,
      );
      assert.equal(deniedPublicDelete.status, 403);
      const publicPostStillExists = await testDatabaseClient.query(
        "SELECT id FROM posts WHERE id = $1",
        [publicDeletePost.id],
      );
      assert.equal(publicPostStillExists.rowCount, 1);

      const ownerPublicDelete = await ownerClient.delete(
        `/api/posts/${publicDeletePost.id}`,
      );
      assert.equal(ownerPublicDelete.status, 200);
    });

    await t.test("notification failures are logged without failing completed actions", async () => {
      const notificationSuccess = await memberClient.post(
        `/api/posts/${nonHivePostId}/like`,
        {},
      );
      assert.equal(notificationSuccess.status, 200);
      const createdNotification = await testDatabaseClient.query(
        `SELECT id FROM notifications
         WHERE recipient_user_id = $1 AND actor_user_id = $2
           AND type = 'post_like' AND post_id = $3`,
        [publicAuthor.id, member.id, nonHivePostId],
      );
      assert.equal(createdNotification.rowCount, 1);

      await testDatabaseClient.query(
        "ALTER TABLE notifications RENAME TO notifications_failure_test",
      );
      try {
        const completedAction = await formerClient.post(
          `/api/posts/${nonHivePostId}/like`,
          {},
        );
        assert.equal(completedAction.status, 200);
        const savedVote = await testDatabaseClient.query(
          "SELECT vote FROM post_votes WHERE user_id = $1 AND post_id = $2",
          [former.id, nonHivePostId],
        );
        assert.equal(savedVote.rows[0]?.vote, 1);

        const failedPrimaryAction = await formerClient.post(
          "/api/posts/999999999/like",
          {},
        );
        assert.equal(failedPrimaryAction.status, 404);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.match(apiOutput, /Failed to create post_like notification/);
      } finally {
        await testDatabaseClient.query(
          "ALTER TABLE notifications_failure_test RENAME TO notifications",
        );
      }
    });

    await t.test("pending Hive requests can be cancelled or resolved by making the Hive public", async () => {
      const cancelHive = await createHive(
        ownerClient,
        `Cancel Request ${process.pid}`,
        true,
      );
      const pendingRequest = await pendingClient.post(
        `/api/hives/${cancelHive.id}/join`,
        {},
      );
      assert.equal(pendingRequest.status, 202);

      const unauthorizedCancel = await outsiderClient.delete(
        `/api/hives/${cancelHive.id}/join`,
      );
      assert.equal(unauthorizedCancel.status, 200);
      const pendingAfterUnauthorizedCancel = await testDatabaseClient.query(
        `SELECT id FROM hive_follow_requests
         WHERE hive_id = $1 AND requester_user_id = $2 AND status = 'pending'`,
        [cancelHive.id, pending.id],
      );
      assert.equal(pendingAfterUnauthorizedCancel.rowCount, 1);

      const cancelled = await pendingClient.delete(
        `/api/hives/${cancelHive.id}/join`,
      );
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.body.requestStatus, "none");
      const requestAfterCancel = await pendingClient.get(
        `/api/hives/${cancelHive.id}`,
      );
      assert.equal(requestAfterCancel.body.requestStatus, "none");
      const membershipAfterCancel = await testDatabaseClient.query(
        "SELECT user_id FROM hive_memberships WHERE hive_id = $1 AND user_id = $2",
        [cancelHive.id, pending.id],
      );
      assert.equal(membershipAfterCancel.rowCount, 0);

      const publishHive = await createHive(
        ownerClient,
        `Publish Request ${process.pid}`,
        true,
      );
      const formerRequest = await formerClient.post(
        `/api/hives/${publishHive.id}/join`,
        {},
      );
      assert.equal(formerRequest.status, 202);

      const published = await ownerClient.patch(
        `/api/hives/${publishHive.id}/privacy`,
        { isPrivate: false },
      );
      assert.equal(published.status, 200);
      assert.equal(published.body.hive.isPrivate, false);
      const detailAfterPublish = await formerClient.get(
        `/api/hives/${publishHive.id}`,
      );
      assert.equal(detailAfterPublish.body.requestStatus, "none");
      assert.equal(detailAfterPublish.body.joined, false);
      const pendingAfterPublish = await testDatabaseClient.query(
        `SELECT id FROM hive_follow_requests
         WHERE hive_id = $1 AND requester_user_id = $2 AND status = 'pending'`,
        [publishHive.id, former.id],
      );
      assert.equal(pendingAfterPublish.rowCount, 0);

      const joinedPublicHive = await formerClient.post(
        `/api/hives/${publishHive.id}/join`,
        {},
      );
      assert.equal(joinedPublicHive.status, 200);
      assert.equal(joinedPublicHive.body.joined, true);

      const unauthorizedPrivacyChange = await outsiderClient.patch(
        `/api/hives/${publishHive.id}/privacy`,
        { isPrivate: true },
      );
      assert.equal(unauthorizedPrivacyChange.status, 404);
      const stillPublic = await formerClient.get(
        `/api/hives/${publishHive.id}`,
      );
      assert.equal(stillPublic.body.hive.isPrivate, false);
    });
  } finally {
    if (apiProcess && apiProcess.exitCode === null) {
      apiProcess.kill();
      await Promise.race([
        once(apiProcess, "exit"),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    }
    if (testDatabaseClient) {
      await testDatabaseClient.end().catch(() => {});
    }
    if (databaseCreated) {
      await adminClient.query(
        `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [databaseName],
      );
      await adminClient.query(`DROP DATABASE "${databaseName}"`);
    }
    await adminClient.end().catch(() => {});
    if (temporaryRuntimeDirectory) {
      fs.rmSync(temporaryRuntimeDirectory, { recursive: true, force: true });
    }
  }
});
