\getenv meeting_password MEETING_PASSWORD
CREATE ROLE meeting LOGIN PASSWORD :'meeting_password';
ALTER DATABASE meeting OWNER TO meeting;
