// Test supervisor only. No privileged connection is passed to the adapter.
import {SQL} from 'bun';
import {randomBytes} from 'node:crypto';

const nonce=()=>randomBytes(32).toString('hex');
export async function createJournalSchema(admin:SQL){
    await admin`CREATE SCHEMA resume`;
    await admin`CREATE TABLE resume.events (
      project text NOT NULL,seq integer NOT NULL CHECK(seq>0),
      operation text NOT NULL CHECK(operation ~ '^[a-f0-9]{64}$'),
      body text NOT NULL CHECK(octet_length(body)<=65536),
      mac text NOT NULL CHECK(mac ~ '^[a-f0-9]{64}$'),
      PRIMARY KEY(project,seq), UNIQUE(project,operation))`;
    await admin`ALTER TABLE resume.events ENABLE ROW LEVEL SECURITY`;
    await admin`ALTER TABLE resume.events FORCE ROW LEVEL SECURITY`;
}

export async function provision(admin:SQL,connection:string,project:string,
  user:'resume_first'|'resume_second'|'resume_reader'|'resume_settings'='resume_first'){
  const password=nonce();
  // DDL cannot bind a value parameter. Only UTF-8 encoded hex enters the
  // policy expression. PostgreSQL compares the decoded canonical tuple.
  const value="convert_from(decode('"+Buffer.from(project,'utf8').toString('hex')+"','hex'),'UTF8')";
  // Only constants above and freshly generated hex enter this fixture DDL.
  await admin.unsafe(`CREATE ROLE ${user} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS
    PASSWORD '${password}'`);
  await admin.unsafe(`GRANT USAGE ON SCHEMA resume TO ${user}`);
  await admin.unsafe(`GRANT ${user==='resume_reader'||user==='resume_settings'?'SELECT':'SELECT,INSERT'} ON resume.events TO ${user}`);
  await admin.unsafe(`CREATE POLICY ${user} ON resume.events FOR ALL TO ${user}
    USING(project=${value}) WITH CHECK(project=${value})`);
  const url=new URL(connection);
  url.username=user;
  url.password=password;
  return {url:url.href,key:nonce()};
}

export async function provisionAuto(url:string,project:string,settings=false){
  const admin=new SQL(url,{max:1});
  try{
    await createJournalSchema(admin);
    const writer=await provision(admin,url,project),reader=await provision(admin,url,project,'resume_reader');
    const setup=await provision(admin,url,project,'resume_second');
    await admin`REVOKE ALL ON resume.events FROM resume_second`;
    await admin`CREATE TABLE resume.auto (
      project text NOT NULL,device uuid NOT NULL,kind text NOT NULL,operation text NOT NULL,
      body text NOT NULL,mac text NOT NULL,PRIMARY KEY(project,device,kind,operation))`;
    await admin`CREATE UNIQUE INDEX auto_version ON resume.auto(project,device,((body::jsonb)->>'sourceId'))
      WHERE kind='admission'`;
    // Pause setup or one admission before commit. The service and native
    // side are unmodified. No authority or pending evidence is seeded.
    await admin`CREATE FUNCTION resume.pause_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(455018,
        CASE NEW.kind WHEN 'enrollment' THEN 2 WHEN 'activation' THEN 3 ELSE 1 END);
        RETURN NEW; END $$`;
    await admin`CREATE TRIGGER pause_ordering BEFORE INSERT ON resume.auto
      FOR EACH ROW WHEN (NEW.kind IN ('enrollment','activation') OR
        (NEW.kind='admission' AND (NEW.body::jsonb)->>'sourceId'='ordering'))
      EXECUTE FUNCTION resume.pause_insert()`;
    await admin`ALTER TABLE resume.auto ENABLE ROW LEVEL SECURITY`;
    await admin`ALTER TABLE resume.auto FORCE ROW LEVEL SECURITY`;
    await admin`GRANT SELECT ON resume.auto TO resume_first,resume_reader,resume_second`;
    await admin`GRANT INSERT ON resume.auto TO resume_second,resume_first`;
    const scope="project=convert_from(decode('"+Buffer.from(project).toString('hex')+"','hex'),'UTF8')";
    await admin.unsafe(`CREATE POLICY enrollment ON resume.auto FOR ALL TO resume_second
      USING(${scope} AND kind IN ('enrollment','activation')) WITH CHECK(${scope} AND kind IN ('enrollment','activation'))`);
    await admin.unsafe(`CREATE POLICY capture ON resume.auto FOR ALL TO resume_first
      USING(${scope}) WITH CHECK(${scope} AND kind IN ('admission','attempt','confirmation','hold'))`);
    await admin.unsafe(`CREATE POLICY reader ON resume.auto FOR SELECT TO resume_reader
      USING(${scope} AND kind IN ('enrollment','activation'))`);
    let policyUrl='';
    if(settings){
      policyUrl=(await provision(admin,url,project,'resume_settings')).url;
      await admin`REVOKE ALL ON resume.events FROM resume_settings`;
      await admin`GRANT SELECT,INSERT ON resume.auto TO resume_settings`;
      await admin.unsafe(`CREATE POLICY settings ON resume.auto FOR ALL TO resume_settings
        USING(${scope} AND kind IN ('enrollment','activation','policy','policy-start'))
        WITH CHECK(${scope} AND kind IN ('policy','policy-start'))`);
      await admin.unsafe(`CREATE POLICY active ON resume.auto FOR SELECT TO resume_reader
        USING(${scope} AND kind IN ('policy','policy-start'))`);
    }
    return {writer:writer.url,reader:reader.url,setup:setup.url,policyUrl,key:Buffer.from(writer.key,'hex')};
  }finally{await admin.close();}
}
