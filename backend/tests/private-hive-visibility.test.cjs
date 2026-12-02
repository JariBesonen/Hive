const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const net = require("node:net");
const path = require("node:path");
const { test } = require("node:test");
const { Client } = require("pg");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);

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
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (this.cookie) {
      headers.cookie = this.cookie;
    }

    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

async function createHivePost(client, hiveId, content) {
  const response = await client.post(`/api/hives/${hiveId}/posts`, {
    caption: content,
  });
  assert.equal(response.status, 201, `create post: ${response.body.message}`);
  return response.body.post;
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

  try {
    await adminClient.connect();
    await adminClient.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;

    const isolatedUrl = new URL(configuredUrl);
    isolatedUrl.pathname = `/${databaseName}`;
    testDatabaseUrl = isolatedUrl.toString();

    testDatabaseClient = new Client({ connectionString: testDatabaseUrl });
    await testDatabaseClient.connect();
    await testDatabaseClient.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(40) UNIQUE NOT NULL,
        email VARCHAR(120) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        display_name VARCHAR(60) NOT NULL,
        bio TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE hives (
        id SERIAL PRIMARY KEY,
        owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(80) UNIQUE NOT NULL,
        description TEXT NOT NULL,
        banner_image TEXT,
        tags TEXT[] NOT NULL DEFAULT '{}',
        is_private BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    apiProcess = spawn(
      process.execPath,
      [path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs"), "server.ts"],
      {
        cwd: path.resolve(__dirname, ".."),
        env: {
          ...process.env,
          DATABASE_URL: testDatabaseUrl,
          NODE_ENV: "test",
          PORT: String(port),
          SESSION_SECRET: "synthetic-private-hive-runtime-tests",
          FRONTEND_URL: "http://127.0.0.1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    apiProcess.stdout.on("data", (chunk) => {
      apiOutput += chunk.toString();
    });
    apiProcess.stderr.on("data", (chunk) => {
      apiOutput += chunk.toString();
    });
    await waitForServer(baseUrl, apiProcess, () => apiOutput);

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
    );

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

    const privateHiveProfile = (client, username) =>
      client.get(`/api/profile/${encodeURIComponent(username)}`);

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
      const leave = await formerClient.delete(`/api/hives/${privateHive.id}/join`);
      assert.equal(leave.status, 200);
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
    });

    await t.test("members can save and retrieve private Hive posts", async () => {
      const save = await memberClient.post(`/api/posts/${privatePost.id}/save`, {});
      assert.equal(save.status, 200);
      const saved = await memberClient.get("/api/profile/me/saved");
      assert.equal(saved.status, 200);
      assert.ok(saved.body.posts.some((post) => post.id === privatePost.id));
    });

    await t.test("members lose saved private-Hive posts after leaving", async () => {
      const leave = await memberClient.delete(`/api/hives/${privateHive.id}/join`);
      assert.equal(leave.status, 200);
      const saved = await memberClient.get("/api/profile/me/saved");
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
      const saved = await memberClient.get("/api/profile/me/saved");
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
      assert.equal(saved.status, 200);
      assert.ok(saved.body.posts.some((post) => post.id === privatePost.id));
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
    );
    const publicHiveCommentResponse = await publicAuthorClient.post(
      `/api/posts/${publicHivePost.id}/comments`,
      { content: "synthetic public Hive comment" },
    );
    assert.equal(publicHiveCommentResponse.status, 201);
    const nonHivePostResult = await testDatabaseClient.query(
      `INSERT INTO posts (user_id, title, content, community)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [
        publicAuthor.id,
        "synthetic non-Hive post",
        "synthetic non-Hive post",
        "general",
      ],
    );
    const nonHivePostId = nonHivePostResult.rows[0].id;
    const nonHiveCommentResponse = await publicAuthorClient.post(
      `/api/posts/${nonHivePostId}/comments`,
      { content: "synthetic non-Hive comment" },
    );
    assert.equal(nonHiveCommentResponse.status, 201);

    await t.test("saved public-Hive and non-Hive posts remain accessible", async () => {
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
  }
});
