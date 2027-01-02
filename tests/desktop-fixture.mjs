export async function setupDesktop(page, session = false) {
  // Loading the full production bundle can take longer than an individual UI action.
  page.setDefaultNavigationTimeout(20000);
  await page.addInitScript(
    ({ platform, session, uiZoomPercent, review }) => {
      const accounts = Array.from({ length: 5 }, (_, i) => ({
        uuid: "row-" + i,
        providerId: "muse",
        alias: "Muse " + (i + 1),
        authState: "authenticated",
        createdAtMs: 12,
        quotaText: "剩余 65%",
        lightweightChat: true,
      }));
      if (session)
        accounts.forEach((a, i) =>
          Object.assign(a, {
            alias: ["CEO007", "文章002", "候补003", "视频001", "研究与策划005"][
              i
            ],
            lightweightChat: false,
            groupName: i ? "内容团队" : "主力号",
            authState: i === 4 ? "logged_out" : "authenticated",
            quotaText: "已用 6% · 12 月 27 日重置 · 另有额外用量",
            quotaDetail: {
              planLabel: "每日用量",
              planValue: "已用 6%",
              planUsedPercent: [6, 18, 0, 42, 0][i],
              planSubtext: "12 月 27 日重置",
              extraUsedPercent: null,
            },
            museAutoApproval: { simple: i === 1 || i === 2 || i === 3 },
          }),
        );
      const state = {
        platform,
        providers: [
          {
            id: "muse",
            name: "Muse",
            shortName: "Muse",
            enabled: true,
            entryUrl: "https://muse.ai",
            homepageUrl: "https://muse.ai",
            verifiedMethods: [],
            callbackOrigins: [],
          },
        ],
        accounts,
        selectedProviderId: "muse",
        activeAccount: null,
        switchingAccount: null,
        warmAccounts: [],
        lastCommitted: null,
        pendingCleanup: [],
        conflicts: [],
        notice: null,
        modalActive: false,
        settings: {
          uiZoomPercent: Number(sessionStorage.getItem("mock.savedZoom")) || uiZoomPercent,
          globalShortcut: "",
          autoApprove: false,
          isolateSameProxyKeepAlive: true,
          silentSyncIntervalMins: 0,
        },
        groupChats: [],
        activeGroupId: null,
        externalAgents: [],
        cueDirectChats: [],
        proxyPools: [],
        stateVersion: 1,
      };
      window.calls = [];
      window.settingsWrites = [];
      window.observed = [];
      window.actions = [];
      const callbacks = [];
      window.listeners = {};
      window.setBoardChats = chats => {
        state.cueDirectChats = chats;
        state.stateVersion++;
        window.listeners["manager-state-changed"]({ payload: structuredClone(state) });
      };
      window.setGroupMessages = (messages) => {
        const group = state.groupChats.find((g) => g.id === state.activeGroupId);
        group.messages = messages;
        state.stateVersion++;
        window.listeners["manager-state-changed"]({ payload: structuredClone(state) });
      };
      if (review) {
        accounts[1].lightweightChat = false;
        state.cueDirectChats.push({
          accountUuid: "row-1",
          providerId: "muse",
          activeTopicId: "current",
          archivedTopics: [{
            id: "earlier", title: "历史话题",
            messages: [{
              id: "earlier-review", role: "assistant", status: "waiting_approval", content: "请确认",
              pendingApproval: { approvalId: "approval-b", summary: "历史审批", options: [] },
            }],
          }],
          messages: [
            { role: "user", content: "检查封面", id: "task" },
            {
              role: "assistant",
              status: "waiting_approval",
              id: "review",
              content: "请先核对",
            },
          ],
        });
      }
      const policy = { paused: false, limit: 5, perAccount: 1, modes: {}, proxyFailures: [] };
      window.__TAURI_INTERNALS__ = {
        transformCallback: (fn) => callbacks.push(fn) - 1,
        invoke: async (cmd, args) => {
          if (cmd === "pick_download_directory") return "/mock/downloads";
          if (cmd === "get_im_channel_statuses") return [];
          if (cmd === "set_ui_zoom") {
            (window.zoomCalls ??= []).push(args);
            if (args.persist) {
              state.settings.uiZoomPercent = args.zoomPercent;
              sessionStorage.setItem("mock.savedZoom", String(args.zoomPercent));
            }
            return structuredClone(state);
          }
          if (cmd === "update_app_settings" || cmd === "update_browser_bridge_config") {
            window.settingsWrites.push(cmd);
            if (cmd === "update_browser_bridge_config") {
              if (window.failBridge) throw Error("模拟伴侣失败");
              state.settings.browserBridge = args;
              return { snapshot: structuredClone(state), status: {} };
            }
            Object.assign(state.settings, args);
            sessionStorage.setItem("mock.savedZoom", String(args.uiZoomPercent));
            state.stateVersion++;
            return structuredClone(state);
          }
          if (["retry_group_message", "send_group_message", "approve_group_message"].includes(cmd)) {
            window.actions.push({ cmd, args });
            return structuredClone(state);
          }
          if (cmd === "set_desktop_left_pane_width") window.bounds = args;
          if (cmd === "muse_review_status") window.observed.push(args.uuid);
          if (cmd === "switch_account")
            state.activeAccount = {
              providerId: args.providerId,
              uuid: args.uuid,
            };
          if (cmd === "window_control") {
            window.actions.push(args.action);
            return null;
          }
          if (cmd === "get_manager_state" || cmd === "get_board_state") return structuredClone(state);
          if (cmd === "board_workspace" && args.action === "task_schedule") {
            const { setting, value } = args.args;
            if (setting === "paused" || setting === "limit") policy[setting] = value;
            return structuredClone(policy);
          }
          if (cmd === "board_workspace" && args.action === "task_reservations")
            return { accounts: [], running: 0 };
          if (cmd === "board_workspace" && args.action === "task_list") return [];
          if (cmd === "switch_direct_chat_topic") {
            const chat = state.cueDirectChats.find(c => c.accountUuid === args.uuid);
            const topic = chat.archivedTopics.find(t => t.id === args.topicId);
            chat.archivedTopics = [{ id: chat.activeTopicId, title: "当前话题", messages: chat.messages }];
            chat.activeTopicId = topic.id;
            chat.messages = topic.messages;
            state.stateVersion++;
            window.actions.push({ cmd, args });
            return structuredClone(state);
          }
          if (
            cmd === "set_account_lightweight_chat" ||
            cmd === "switch_account"
          ) {
            window.actions.push({ cmd, args });
            if (cmd === "set_account_lightweight_chat") {
              accounts.find((a) => a.uuid === args.uuid).lightweightChat =
                args.enabled;
            }
            state.stateVersion++;
            return structuredClone(state);
          }
          if (cmd === "muse_review_status") {
            if (session)
              return [
                window.report ||
                  {
                    "row-1": "waiting",
                    "row-2": "manual",
                    "row-3": "submitted",
                  }[args.uuid],
                args.uuid === "row-3" ? 2 : 0,
                window.discoveryHealth,
              ];
            return args.uuid === "row-0" ? ["submitted", 2] : ["waiting", 0];
          }
          if (cmd === "set_muse_auto_approval") {
            (window.approvalWrites ??= []).push(args);
            const a = accounts.find((a) => a.uuid === args.uuid);
            a.museAutoApproval ??= {
              browser: false,
              web: false,
              receive: false,
            };
            a.museAutoApproval[args.kind] = args.enabled;
            state.stateVersion++;
            return structuredClone(state);
          }
          if (cmd === "set_muse_approval_rules") {
            (window.ruleWrites ??= []).push(args);
            const account = accounts.find(account => account.uuid === args.uuid);
            account.museAutoApproval ??= {simple:false,browser:false,web:false,receive:false};
            account.museAutoApproval.mode = args.mode;
            account.museAutoApproval.keywords = args.keywords;
            state.stateVersion++;
            return structuredClone(state);
          }
          if (cmd === "create_group_chat") {
            const group = {
              id: "group-" + state.groupChats.length,
              name: args.name,
              members: args.members,
              messages: [],
              workflowMode: "parallel",
              maxRelayHops: 2,
              commander: null,
              createdAtMs: Date.now(),
              sharedSkills: [],
              memberRoles: [],
              threadBindings: [],
            };
            state.groupChats.push(group);
            state.activeAccount = null;
            state.activeGroupId = group.id;
            state.stateVersion++;
            window.actions.push({ cmd, args });
            return structuredClone(state);
          }
          if (cmd === "update_group_workflow") {
            const group = state.groupChats.find((g) => g.id === args.groupId);
            group.workflowMode = args.workflowMode;
            group.maxRelayHops = args.maxRelayHops;
            group.commander = args.commander ?? group.members[0];
            state.stateVersion++;
            window.actions.push({ cmd, args });
            return structuredClone(state);
          }
          if (cmd === "send_direct_message") {
            window.calls.push(args);
            state.stateVersion++;
            state.cueDirectChats.push({
              accountUuid: args.uuid,
              providerId: "muse",
              messages: [
                { role: "user", content: args.content, id: "U" },
                {
                  role: "assistant",
                  id: "R",
                  content: "",
                  status: "sending",
                  createdAtMs: Date.now(),
                },
              ],
            });
            return structuredClone(state);
          }
          if (cmd === "plugin:event|listen") {
            window.listeners[args.event] = callbacks[args.handler];
            return args.handler;
          }
          if (cmd === "set_modal_active") {
            state.modalActive = args.active;
            return null;
          }
          return null;
        },
      };
    },
    {
      review: !!process.env.TEST_REVIEW,
      platform: process.env.BOARD_PLATFORM || "macos",
      session,
      uiZoomPercent: Number(process.env.BOARD_ZOOM || 100),
    },
  );
}
