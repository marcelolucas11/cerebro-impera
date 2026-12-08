-- =============================================================================
-- The sender (D96): notices to phones and the weekly report by e-mail go out
-- from a service of their own, connected as `cerebro_sender`. These are the
-- routines that read across people (whose notices are waiting, the numbers of
-- the week, the mail server's sealed password), so the API no longer calls
-- them: an API that was taken over cannot read through them what no session
-- in it can see. The role reads no table and can only call the five functions
-- below; its password is in a folder of the configuration only it mounts.
--
-- The other routines stay with the API: they return only counts and do what
-- their schedule would do anyway (reminders, rules on due dates, the trash,
-- the report itself), or touch the attachments the API already holds.
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cerebro_sender') THEN
    CREATE ROLE cerebro_sender NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;
GRANT USAGE ON SCHEMA app TO cerebro_sender;

REVOKE EXECUTE ON FUNCTION
  app.take_pushes(integer),
  app.push_answered(text, boolean, boolean),
  app.take_report_mail(),
  app.report_for_mail(uuid),
  app.report_mail_failed(uuid)
FROM cerebro_app;

GRANT EXECUTE ON FUNCTION
  app.take_pushes(integer),
  app.push_answered(text, boolean, boolean),
  app.take_report_mail(),
  app.report_for_mail(uuid),
  app.report_mail_failed(uuid)
TO cerebro_sender;
