import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  toolApplications,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { aggregatorProviderQuestion } from "@paperclipai/shared";
import { connectionIntentService } from "../services/connection-intents.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

// A Composio MCP server that a person added as their own connection carries no
// catalog identity. Search must still treat it as the installed Composio route.
describeEmbeddedPostgres(
  "connectionIntentService with a self-added Composio connection",
  () => {
    let db!: ReturnType<typeof createDb>;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const tempDb = await startEmbeddedPostgresTestDatabase(
        "paperclip-installed-composio-",
      );
      cleanup = tempDb.cleanup;
      db = createDb(tempDb.connectionString);
    }, 60_000);

    afterAll(async () => {
      await cleanup?.();
    });

    async function fixture(
      options: {
        url?: string;
        install?: boolean;
        toolName?: string;
        healthStatus?: string;
      } = {},
    ) {
      const [company] = await db
        .insert(companies)
        .values({
          name: "Composio fixture",
          issuePrefix: `C${randomUUID().slice(0, 7)}`,
        })
        .returning();
      const [agent] = await db
        .insert(agents)
        .values({
          companyId: company.id,
          name: "Analyst",
          role: "general",
          adapterType: "process",
        })
        .returning();
      await db.insert(companyMemberships).values({
        companyId: company.id,
        principalType: "user",
        principalId: "composio-user",
        membershipRole: "owner",
        status: "active",
      });
      const [issue] = await db
        .insert(issues)
        .values({
          companyId: company.id,
          title: "Read ads",
          status: "in_progress",
          assigneeAgentId: agent.id,
        })
        .returning();
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: agent.id,
          status: "running",
          responsibleUserId: "composio-user",
          contextSnapshot: { issueId: issue.id },
        })
        .returning();
      const [application] = await db
        .insert(toolApplications)
        .values({
          companyId: company.id,
          applicationKey: randomUUID(),
          name: "Own MCP server",
          type: "mcp_http",
        })
        .returning();
      const [connection] = await db
        .insert(toolConnections)
        .values({
          companyId: company.id,
          applicationId: application.id,
          uid: randomUUID(),
          name: "Own Composio server",
          transport: "mcp_remote",
          authKind: "none",
          credentialPolicy: "shared",
          enabled: true,
          status: "active",
          healthStatus: options.healthStatus ?? "ok",
          config: {
            url:
              options.url ??
              "https://backend.composio.dev/tool_router/session-fixture/mcp",
          },
        })
        .returning();
      await db.insert(connectionGrants).values({
        companyId: company.id,
        connectionId: connection.id,
        kind: "organization",
        status: "active",
      });
      if (options.install !== false) {
        await db.insert(toolConnectionInstalls).values({
          companyId: company.id,
          connectionId: connection.id,
          targetType: "company",
          targetId: company.id,
        });
      }
      const toolName = options.toolName ?? "COMPOSIO_MULTI_EXECUTE_TOOL";
      await db.insert(toolCatalogEntries).values({
        companyId: company.id,
        connectionId: connection.id,
        toolName,
        name: toolName,
        versionHash: "v1",
        entryKind: "tool",
        status: "active",
        riskLevel: "destructive",
      });
      const [profile] = await db
        .insert(toolProfiles)
        .values({ companyId: company.id, profileKey: randomUUID(), name: "All tools", status: "active", defaultAction: "allow" })
        .returning();
      await db
        .insert(toolProfileBindings)
        .values({ companyId: company.id, profileId: profile.id, targetType: "company", targetId: company.id });
      const claims = {
        sub: agent.id,
        company_id: company.id,
        run_id: run.id,
        responsible_user_id: "composio-user",
        scope: "connection_intents" as const,
        iat: 1,
        exp: 2,
        instance_id: "test",
      };
      return {
        company,
        agent,
        issue,
        run,
        connection,
        profile,
        claims,
        service: connectionIntentService(db),
      };
    }

    async function answeredChoice(
      f: Awaited<ReturnType<typeof fixture>>,
      optionId: string,
    ) {
      const first = aggregatorProviderQuestion("googleads", "Google Ads", [
        {
          service: "via:composio:googleads",
          name: "Google Ads through Composio",
          source: "aggregator",
          state: "available",
          description: "",
          logoUrl: null,
          methods: [],
          connectionId: null,
          reason: "",
          aggregator: {
            provider: "composio",
            targetService: "googleads",
            targetName: "Google Ads",
            evidenceUrl: null,
            verifiedAt: new Date().toISOString(),
            readiness: "requires_provider_setup",
          },
        },
      ]);
      const [row] = await db
        .insert(issueThreadInteractions)
        .values({
          companyId: f.company.id,
          issueId: f.issue.id,
          kind: "ask_user_questions",
          status: "answered",
          createdByAgentId: f.agent.id,
          addresseeUserId: "composio-user",
          resolvedByUserId: "composio-user",
          resolvedAt: new Date(),
          payload: { version: 1, questions: [first] },
          result: {
            version: 1,
            answers: [{ questionId: first.id, optionIds: [optionId] }],
          },
        })
        .returning();
      return row;
    }

    it.each(["Google Ads", "Meta Ads"])(
      "reports %s as reachable through the installed connection without a provider question",
      async (app) => {
        const f = await fixture();
        const found = await f.service.search(f.claims, app);
        expect(found.providerQuestion).toBeUndefined();
        expect(found.results).toEqual([
          expect.objectContaining({
            service: `connection:${f.connection.id}`,
            state: "ready",
            connectionId: f.connection.id,
          }),
        ]);
        expect(found.instruction).toContain("COMPOSIO_MULTI_EXECUTE_TOOL");
      },
    );

    it("creates no setup card for a Composio route that the installed connection already serves", async () => {
      const f = await fixture();
      const choice = await answeredChoice(f, "via:composio:googleads");
      const requested = await f.service.request(
        f.claims,
        "via:composio:googleads",
        { selectionInteractionId: choice.id },
      );
      const direct = await f.service.request(f.claims, "composio", {
        targetService: "googleads",
      });
      for (const result of [requested, direct]) {
        expect(result).toMatchObject({
          state: "ready",
          connectionId: f.connection.id,
          interactionId: null,
        });
      }
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, f.issue.id));
      expect(rows.map((row) => row.kind)).toEqual(["ask_user_questions"]);
    });

    it("keeps a recorded decline", async () => {
      const f = await fixture();
      await answeredChoice(f, "none");
      const found = await f.service.search(f.claims, "Google Ads");
      expect(found.results).toEqual([]);
      expect(found.instruction).toContain("declined");
    });

    async function closeQuestion(f: Awaited<ReturnType<typeof fixture>>, values: Partial<typeof issueThreadInteractions.$inferInsert>) {
      await answeredChoice(f, "via:composio:googleads");
      await db
        .update(issueThreadInteractions)
        .set({ result: null, resolvedByUserId: null, resolvedByAgentId: null, ...values })
        .where(eq(issueThreadInteractions.issueId, f.issue.id));
      return f.service.search(f.claims, "Google Ads");
    }

    it("keeps a recorded choice of another provider", async () => {
      const f = await fixture();
      await answeredChoice(f, "via:zapier:googleads");
      const found = await f.service.search(f.claims, "Google Ads");
      expect(found.results.some((item) => item.connectionId === f.connection.id)).toBe(false);
    });

    it("ignores a question the agent withdrew", async () => {
      const f = await fixture();
      const found = await closeQuestion(f, { status: "cancelled", resolvedByAgentId: f.agent.id });
      expect(found.results[0]).toMatchObject({ state: "ready", connectionId: f.connection.id });
    });

    it("treats a question skipped by the person as a decline", async () => {
      const f = await fixture();
      const found = await closeQuestion(f, { status: "cancelled", resolvedByUserId: "composio-user" });
      expect(found.results).toEqual([]);
      expect(found.instruction).toContain("declined");
    });

    it("keeps waiting while the question is open", async () => {
      const f = await fixture();
      const found = await closeQuestion(f, { status: "pending" });
      expect(found.instruction).toContain("already pending");
    });

    it("keeps the provider question when two Composio servers are usable", async () => {
      const f = await fixture();
      const [second] = await db
        .insert(toolConnections)
        .values({ ...f.connection, id: randomUUID(), uid: randomUUID(), name: "Second Composio" })
        .returning();
      await db.insert(connectionGrants).values({ companyId: f.company.id, connectionId: second.id, kind: "organization", status: "active" });
      await db.insert(toolConnectionInstalls).values({ companyId: f.company.id, connectionId: second.id, targetType: "company", targetId: f.company.id });
      await db.insert(toolCatalogEntries).values({ companyId: f.company.id, connectionId: second.id, toolName: "COMPOSIO_MULTI_EXECUTE_TOOL", name: "COMPOSIO_MULTI_EXECUTE_TOOL", versionHash: "v1", entryKind: "tool", status: "active", riskLevel: "destructive" });
      const found = await f.service.search(f.claims, "Google Ads");
      expect(found.providerQuestion).toBeDefined();
    });

    it("checks the endpoint the runtime would call, not a leftover URL", async () => {
      const f = await fixture();
      await db
        .update(toolConnections)
        .set({ config: { endpoint: "https://other.example.test/mcp" }, transportConfig: { url: "https://backend.composio.dev/mcp" } })
        .where(eq(toolConnections.id, f.connection.id));
      expect((await f.service.search(f.claims, "Google Ads")).providerQuestion).toBeDefined();
      await db.update(toolConnections).set({ transport: "local_stdio", config: { url: "https://backend.composio.dev/mcp" } }).where(eq(toolConnections.id, f.connection.id));
      expect((await f.service.search(f.claims, "Google Ads")).providerQuestion).toBeDefined();
    });

    it.each([
      [
        "the server is not hosted by Composio",
        { url: "https://composio.dev.example.test/mcp" },
      ],
      ["the connection is not installed for the agent", { install: false }],
      ["the execute tool is missing", { toolName: "archive_read" }],
      ["the connection needs attention", { healthStatus: "error" }],
    ])("keeps the provider question when %s", async (_label, options) => {
      const f = await fixture(options);
      const found = await f.service.search(f.claims, "Google Ads");
      expect(found.providerQuestion).toBeDefined();
    });

    it("keeps the provider question when the profile excludes the execute tool", async () => {
      const f = await fixture();
      await db
        .insert(toolProfileEntries)
        .values({ companyId: f.company.id, profileId: f.profile.id, effect: "exclude", selectorType: "tool_name", toolName: "COMPOSIO_MULTI_EXECUTE_TOOL" });
      const found = await f.service.search(f.claims, "Google Ads");
      expect(found.providerQuestion).toBeDefined();
    });

    it("does not override an explicitly requested other provider", async () => {
      const f = await fixture();
      const found = await f.service.search(
        f.claims,
        "Google Ads through Zapier",
      );
      expect(
        found.results.some((item) => item.connectionId === f.connection.id),
      ).toBe(false);
      expect(found.instruction).toContain("requested external provider is unavailable");
      expect(found.results).toEqual([]);
    });
  },
);
