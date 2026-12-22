import { describe, expect, test } from "bun:test";
import { parseCatalog } from "./catalog.ts";

/**
 * Hints longer than the cap or of more than one sentence, kept from before it
 * held. The list only shrinks: rewrite a hint and take its id off, never add one.
 */
const frozen: readonly string[] = [
  "audit_intro",
  "auth_code_backup_intro",
  "auth_no_email_intro",
  "auth_reset_note",
  "channel_field_access_token_hint",
  "channel_field_bot_token_hint",
  "channel_field_chat_id_hint",
  "channel_field_discord_url_hint",
  "channel_field_googlechat_url_hint",
  "channel_field_kept",
  "channel_field_routing_key_hint",
  "channel_field_server_hint",
  "channel_field_slack_url_hint",
  "channel_field_teams_url_hint",
  "channel_field_topic_hint",
  "channel_field_url_hint",
  "channel_preview_hint",
  "channel_security_none_hint",
  "channel_security_starttls_hint",
  "component_field_description_hint",
  "component_section_monitors_hint",
  "component_status_derived_hint",
  "incident_field_impact_hint",
  "incident_field_message_hint",
  "incident_fix_hint",
  "incident_resolve_hint",
  "incident_resolved_note",
  "incident_section_components_hint",
  "maintenance_field_message_hint",
  "maintenance_repeat_monthly_hint",
  "maintenance_repeat_weekly_hint",
  "maintenance_section_components_hint",
  "maintenance_series_edit_hint",
  "maintenance_series_occurrences_hint",
  "maintenance_series_times_hint",
  "maintenance_times_hint",
  "monitor_confirmations_hint",
  "monitor_field_answer_expected_hint",
  "monitor_field_ca_certificates_hint",
  "monitor_field_client_certificate_hint",
  "monitor_field_client_key_hint",
  "monitor_field_command_mongodb_hint",
  "monitor_field_connection_url_mysql_hint",
  "monitor_field_container_hint",
  "monitor_field_degraded_hint",
  "monitor_field_docker_endpoint_hint",
  "monitor_field_grpc_service_hint",
  "monitor_field_grpc_tls_hint",
  "monitor_field_headers_hint",
  "monitor_field_host_hint",
  "monitor_field_oauth_token_url_hint",
  "monitor_field_proxy_hint",
  "monitor_field_query_hint",
  "monitor_field_trust_any_issuer_hint",
  "monitor_field_udp_expected_hint",
  "monitor_field_websocket_expected_hint",
  "monitor_field_websocket_message_hint",
  "monitor_registration_unknown_hint",
  "monitor_section_heartbeat_hint",
  "monitor_section_tls_hint",
  "monitor_share_credentials_hint",
  "onboarding_account_lead",
  "onboarding_database_lead",
  "onboarding_database_postgres_note",
  "onboarding_database_url_line",
  "onboarding_language_lead",
  "onboarding_public_address_hint",
  "public_subscribe_feed_hint",
  "report_dates_note",
  "report_lead",
  "report_members_group",
  "report_members_page",
  "report_notes",
  "report_target_description",
  "setting_api_key_new_intro",
  "setting_api_key_others_intro",
  "setting_api_key_own_intro",
  "setting_api_key_secret_intro",
  "setting_auth_email_intro",
  "setting_authenticator_intro",
  "setting_backup_intro",
  "setting_calendar_hint",
  "setting_database_hint",
  "setting_export_lead",
  "setting_import_hold_hint",
  "setting_import_lead",
  "setting_locations_intro",
  "setting_locations_main_note",
  "setting_metrics_intro",
  "setting_metrics_new_token_note",
  "setting_metrics_token_intro",
  "setting_metrics_turn_off_note",
  "setting_name_note",
  "setting_overrides_lead",
  "setting_owner_only_field",
  "setting_probe_new_token_note",
  "setting_probe_refused_note",
  "setting_probe_token_intro",
  "setting_public_address_hint",
  "setting_release_check_hint",
  "setting_request_log_hint",
  "setting_require_second_step_line",
  "setting_reserve_note",
  "setting_retention_hint",
  "setting_second_step_intro",
  "setting_sessions_note",
  "setting_setup_intro",
  "setting_size_budget_hint",
  "setting_sso_client_secret_kept",
  "setting_sso_default_role_hint",
  "setting_sso_domains_hint",
  "setting_sso_require_hint",
  "setting_sso_role_rules_hint",
  "setting_trusted_proxies_hint",
  "team_intro",
  "team_invitation_intro",
  "team_role_owner_line",
  "team_role_responder_line",
];

/** How many are left. It goes down with each hint rewritten, and never up. */
const frozenCount = 118;

const cap = 80;
/** The endings the catalog gives a line that explains a field, a card or a choice. */
const hintId = /_(?:hint|intro|lead|line|note)$/;
/** The two elements that show such a line, whatever its id ends in. */
const described = /<(FieldDescription|CardDescription)\b[\s\S]*?<\/\1>/g;
const quotedId = /"([a-z][a-z0-9]*(?:_[a-z0-9]+)+)"/g;
/** A sentence's end with another sentence after it. */
const nextSentence = /[.!?]\s+\S/;

const root = `${import.meta.dir}/..`;
const { messages } = parseCatalog(
  "en",
  await Bun.file(`${root}/locales/en/messages.po`).text()
);

/** Every id written inside a description element. */
async function describedIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  for await (const path of new Bun.Glob("src/**/*.tsx").scan(root)) {
    const source = await Bun.file(`${root}/${path}`).text();
    for (const [element] of source.matchAll(described)) {
      for (const [, id] of element.matchAll(quotedId)) {
        ids.add(id ?? "");
      }
    }
  }
  return ids;
}

const shown = await describedIds();
const hints = messages.filter(({ id }) => hintId.test(id) || shown.has(id));
const tooLong = hints
  .filter(({ text }) => text.length > cap || nextSentence.test(text))
  .map(({ id }) => id);

describe("a hint in the English catalog", () => {
  test("a hint is found by its id's ending and by the element that shows it", () => {
    const ids = hints.map(({ id }) => id);
    expect(ids).toContain("page_field_default_hint");
    // No hint's ending: only the element says it is one.
    expect(ids).toContain("page_image_types");
    expect(ids).not.toContain("page_field_title");
  });

  test(`a hint is one sentence of at most ${cap} characters, but for the frozen list`, () => {
    expect(tooLong.filter((id) => !frozen.includes(id))).toEqual([]);
  });

  test("a hint leaves the frozen list once it is short, and none joins it", () => {
    expect(frozen.filter((id) => !tooLong.includes(id))).toEqual([]);
    expect(frozen).toHaveLength(frozenCount);
  });
});
