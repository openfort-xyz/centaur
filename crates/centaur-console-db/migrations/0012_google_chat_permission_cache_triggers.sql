-- Google Chat permissions feed the sync config like Slack channel permissions,
-- so bump the same grantees through the trigger functions 0011 defines.
CREATE TRIGGER trg_gchat_space_perms_ins_sync_config
    AFTER INSERT ON public.google_chat_space_permissions
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.trg_slack_perms_insert_sync_config();

CREATE TRIGGER trg_gchat_space_perms_del_sync_config
    AFTER DELETE ON public.google_chat_space_permissions
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.trg_slack_perms_delete_sync_config();

CREATE TRIGGER trg_gchat_space_perms_upd_sync_config
    AFTER UPDATE ON public.google_chat_space_permissions
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.trg_slack_perms_update_sync_config();

CREATE TRIGGER trg_gchat_dm_perms_ins_sync_config
    AFTER INSERT ON public.google_chat_dm_permissions
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.trg_slack_perms_insert_sync_config();

CREATE TRIGGER trg_gchat_dm_perms_del_sync_config
    AFTER DELETE ON public.google_chat_dm_permissions
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.trg_slack_perms_delete_sync_config();

CREATE TRIGGER trg_gchat_dm_perms_upd_sync_config
    AFTER UPDATE ON public.google_chat_dm_permissions
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION public.trg_slack_perms_update_sync_config();
