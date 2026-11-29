# Read-only: what each store currently has for BalauDeck. Run via
# scripts/store-status.sh (it loads fastlane/.env and picks fastlane's Ruby).
# The Play part opens a temporary edit to read tracks and deletes it unchanged.
require "spaceship"
require "google/apis/androidpublisher_v3"
require "googleauth"

BUNDLE = "com.okdii.balaudeck"

Spaceship::ConnectAPI.token = Spaceship::ConnectAPI::Token.create(
  key_id: ENV.fetch("ASC_KEY_ID"),
  issuer_id: ENV.fetch("ASC_ISSUER_ID"),
  filepath: File.expand_path(ENV.fetch("ASC_KEY_PATH")),
)
app = Spaceship::ConnectAPI::App.find(BUNDLE) or abort("ASC: #{BUNDLE} not found")
puts "App Store Connect — #{app.name}"
%w[IOS MAC_OS].each do |p|
  app.get_app_store_versions(filter: { platform: p }, limit: 3, includes: "build").each do |v|
    b = v.build rescue nil
    puts "  #{p.ljust(6)} #{v.version_string.ljust(7)} #{v.app_store_state.ljust(22)} build #{b&.version || '-'}"
  end
end
%w[IOS MAC_OS].each do |p|
  b = Spaceship::ConnectAPI::Build.all(app_id: app.id, sort: "-uploadedDate", limit: 1, platform: p).first rescue nil
  puts "  latest #{p} upload: #{b.app_version} (#{b.version}) #{b.processing_state} #{b.uploaded_date}" if b
end

svc = Google::Apis::AndroidpublisherV3::AndroidPublisherService.new
svc.authorization = Google::Auth::ServiceAccountCredentials.make_creds(
  json_key_io: File.open(File.expand_path(ENV.fetch("PLAY_JSON_KEY"))),
  scope: "https://www.googleapis.com/auth/androidpublisher",
)
edit = svc.insert_edit(BUNDLE)
begin
  puts "Google Play — #{BUNDLE}"
  svc.list_edit_tracks(BUNDLE, edit.id).tracks.each do |t|
    (t.releases || []).each do |r|
      puts "  #{t.track.ljust(11)} #{r.name.to_s.ljust(7)} vc #{(r.version_codes || []).join(',').ljust(6)} #{r.status}"
    end
  end
ensure
  svc.delete_edit(BUNDLE, edit.id) rescue nil
end
