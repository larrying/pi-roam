// Test-only helper: creates Project workspaces and reports ids. Never part of the production image.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { CompatibleKind } from "@earendil-works/pi-roam/v1/providers";
import { Http, makeWorkspace, ServerRuntime, Things, thingIdFor } from "@earendil-works/pi-roam/v1/server";
import { testSetupPlugin } from "./plugin.ts";

export default defineFacet((host) => {
	contribute(host, testSetupPlugin.id("http"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.contribute(Http, {
			routes: {
				"GET /x/test.setup/state": {
					crossSite: true,
					handler: async (_request, ctx) =>
						runtime.value.host.root(async (root) => {
							const things = await root.get(Things, {});
							const pi = await things.pi({}, root);
							const owner = await things.owner({}, root);
							const providerId = thingIdFor(pi, CompatibleKind, "mock");
							return { kind: "json", status: 200, value: { pi, owner, providerId } };
						}, ctx),
				},
				"POST /x/test.setup/project": {
					crossSite: true,
					handler: async (request, ctx) =>
						runtime.value.host.root(async (root) => {
							const body = (await request.json()) as Record<string, unknown>;
							const things = await root.get(Things, {});
							const pi = await things.pi({}, root);
							const owner = await things.owner({}, root);
							const providerId = thingIdFor(pi, CompatibleKind, "mock");
							const model =
								body.model ??
								({
									provider: providerId,
									model: (body.modelId as string | undefined) ?? "mock-model",
									thinking: "medium",
								} as unknown);
							const made = await makeWorkspace(
								things,
								Project,
								{
									workspace: pi,
									name: (body.name as string | undefined) ?? "Test Project",
									input: { folder: (body.folder as string | undefined) ?? "/tmp", model },
									by: { kind: "person", person: owner },
								},
								root,
							);
							return { kind: "json", status: 200, value: { workspace: made.workspace, pi, owner, providerId } };
						}, ctx),
				},
			},
		});
	});
});
