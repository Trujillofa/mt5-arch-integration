//+------------------------------------------------------------------+
//| ExportEconomicCalendar.mq5                                       |
//| Read-only MetaQuotes economic-calendar history export. No orders.|
//| Writes MQL5/Files/<InpOutDir>/calendar_values_<from>_<to>.csv    |
//| and calendar_export_complete.json. time_server is the raw        |
//| trade-server wall clock (NOT UTC).                               |
//+------------------------------------------------------------------+
#property copyright "mt5-arch-integration"
#property version   "1.00"
#property script_show_inputs

input string                      InpBroker      = "";
input string                      InpCountries   = "US,EU,GB,JP,AU,CA,CH,NZ,CN";
input datetime                    InpFrom        = D'2015.01.01 00:00:00';
input datetime                    InpTo          = 0;  // 0 = TimeCurrent()
input ENUM_CALENDAR_EVENT_IMPORTANCE InpMinImportance = CALENDAR_IMPORTANCE_MODERATE;
input string                      InpOutDir      = "mt5_arch\\calendar";
input string                      InpChallengeFile = "mt5_arch\\calendar\\export_calendar_challenge.json";

string g_csv_name = "";
string g_csv_sha  = "";
string g_first_time = "";
string g_last_time  = "";
long   g_total_rows = 0;
string g_country_codes[];
long   g_country_counts[];
string g_requested_countries[];
string g_resolved_countries[];
string g_missing_countries[];
long   g_duplicate_values = 0;
long   g_metadata_missing = 0;
long   g_failed_queries = 0;
long   g_valid_empty_chunks = 0;
long   g_chunks_exported = 0;

//+------------------------------------------------------------------+
string JEsc(const string s)
  {
   string o = s;
   StringReplace(o, "\\", "\\\\");
   StringReplace(o, "\"", "\\\"");
   StringReplace(o, "\r", "\\r");
   StringReplace(o, "\n", "\\n");
   return o;
  }

string CsvEsc(const string s)
  {
   if(StringFind(s, ",") < 0 && StringFind(s, "\"") < 0 &&
      StringFind(s, "\n") < 0 && StringFind(s, "\r") < 0)
      return s;
   string o = s;
   StringReplace(o, "\"", "\"\"");
   return "\"" + o + "\"";
  }

string ReadTextFileRaw(const string path)
  {
   int h = FileOpen(path, FILE_READ | FILE_TXT | FILE_ANSI | FILE_SHARE_READ);
   if(h == INVALID_HANDLE)
     {
      Print("ReadTextFileRaw FileOpen fail err=", GetLastError(), " path=", path);
      return "";
     }
   string raw = "";
   while(!FileIsEnding(h))
      raw += FileReadString(h);
   FileClose(h);
   return raw;
  }

string ExtractJsonString(const string body, const string key)
  {
   int p = StringFind(body, "\"" + key + "\"");
   if(p < 0)
      return "";
   int colon = StringFind(body, ":", p);
   if(colon < 0)
      return "";
   int q1 = StringFind(body, "\"", colon + 1);
   if(q1 < 0)
      return "";
   int q2 = StringFind(body, "\"", q1 + 1);
   if(q2 < 0)
      return "";
   return StringSubstr(body, q1 + 1, q2 - q1 - 1);
  }

string Sha256File(const string path)
  {
   int h = FileOpen(path, FILE_READ | FILE_BIN);
   if(h == INVALID_HANDLE)
      return "";
   int size = (int)FileSize(h);
   uchar data[];
   ArrayResize(data, size);
   if(size > 0)
      FileReadArray(h, data, 0, size);
   FileClose(h);
   uchar key[];
   uchar digest[];
   int n = (int)CryptEncode(CRYPT_HASH_SHA256, data, key, digest);
   if(n <= 0)
     {
      Print("CryptEncode SHA256 failed err=", GetLastError());
      return "";
     }
   string hex = "";
   for(int i = 0; i < n; i++)
      hex += StringFormat("%02x", digest[i]);
   return hex;
  }

bool SeenValue(const long id, long &seen[])
  {
   int n = ArraySize(seen);
   for(int i = 0; i < n; i++)
      if(seen[i] == id)
         return true;
   return false;
  }

void AddCountryRow(const string code)
  {
   int n = ArraySize(g_country_codes);
   for(int i = 0; i < n; i++)
      if(g_country_codes[i] == code)
        {
         g_country_counts[i]++;
         return;
        }
   ArrayResize(g_country_codes, n + 1);
   ArrayResize(g_country_counts, n + 1);
   g_country_codes[n] = code;
   g_country_counts[n] = 1;
  }

string CountryRowsJson()
  {
   string out = "{";
   int n = ArraySize(g_country_codes);
   for(int i = 0; i < n; i++)
     {
      if(i > 0)
         out += ",";
      out += "\"" + JEsc(g_country_codes[i]) + "\":" + IntegerToString(g_country_counts[i]);
     }
   out += "}";
   return out;
  }

string StringArrayJson(const string &items[])
  {
   string out = "[";
   int n = ArraySize(items);
   for(int i = 0; i < n; i++)
     {
      if(i > 0)
         out += ",";
      out += "\"" + JEsc(items[i]) + "\"";
     }
   return out + "]";
  }

void AddString(string &arr[], const string value)
  {
   int n = ArraySize(arr);
   ArrayResize(arr, n + 1);
   arr[n] = value;
  }

string ValueCsv(const MqlCalendarValue &v, const MqlCalendarEvent &ev,
                const string country_code, const string currency)
  {
   string line = IntegerToString(v.id);
   line += "," + IntegerToString(v.event_id);
   line += "," + CsvEsc(ev.event_code);
   line += "," + CsvEsc(ev.name);
   line += "," + CsvEsc(country_code);
   line += "," + CsvEsc(currency);
   line += "," + IntegerToString((int)ev.importance);
   line += "," + IntegerToString((int)ev.type);
   line += "," + IntegerToString((int)ev.sector);
   line += "," + IntegerToString((int)ev.frequency);
   line += "," + IntegerToString((int)ev.time_mode);
   line += "," + IntegerToString((int)ev.unit);
   line += "," + IntegerToString(ev.multiplier);
   line += "," + IntegerToString(ev.digits);
   line += "," + TimeToString(v.time, TIME_DATE | TIME_SECONDS);
   if(v.period > 0)
      line += "," + TimeToString(v.period, TIME_DATE | TIME_MINUTES);
   else
      line += ",";
   line += "," + IntegerToString(v.revision);
   int digits = (int)ev.digits;
   if(digits < 0)
      digits = 0;
   if(v.HasActualValue())
      line += "," + DoubleToString(v.GetActualValue(), digits);
   else
      line += ",";
   if(v.HasForecastValue())
      line += "," + DoubleToString(v.GetForecastValue(), digits);
   else
      line += ",";
   if(v.prev_value != LONG_MIN)
      line += "," + DoubleToString((double)v.prev_value / 1000000.0, digits);
   else
      line += ",";
   if(v.revised_prev_value != LONG_MIN)
      line += "," + DoubleToString((double)v.revised_prev_value / 1000000.0, digits);
   else
      line += ",";
   line += "," + IntegerToString(v.impact_type);
   return line;
  }

bool FindEvent(const long event_id, const MqlCalendarEvent &events[],
               MqlCalendarEvent &out_event)
  {
   int n = ArraySize(events);
   for(int i = 0; i < n; i++)
     {
      if(events[i].id == event_id)
        {
         out_event = events[i];
         return true;
        }
     }
   return false;
  }

void WriteCompletion(const bool ok, const string broker,
                     const string challenge_raw, const string run_id)
  {
   string path = InpOutDir + "\\calendar_export_complete.json";
   int h = FileOpen(path, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(h == INVALID_HANDLE)
     {
      Print("WriteCompletion FileOpen fail err=", GetLastError(), " path=", path);
      return;
     }
   long login = AccountInfoInteger(ACCOUNT_LOGIN);
   string server = AccountInfoString(ACCOUNT_SERVER);
   string company = AccountInfoString(ACCOUNT_COMPANY);
   bool connected = (bool)TerminalInfoInteger(TERMINAL_CONNECTED);
   string j = "{";
   j += "\"schema_version\":1,";
   j += "\"exporter_version\":\"1.0.0\",";
   j += "\"ok\":" + (ok ? "true" : "false") + ",";
   j += "\"run_id\":\"" + JEsc(run_id) + "\",";
   j += "\"challenge_echo\":\"" + JEsc(challenge_raw) + "\",";
   j += "\"broker\":\"" + JEsc(broker) + "\",";
   j += "\"terminal_connected\":" + (connected ? "true" : "false") + ",";
   j += "\"account_login\":" + IntegerToString(login) + ",";
   j += "\"account_server\":\"" + JEsc(server) + "\",";
   j += "\"account_company\":\"" + JEsc(company) + "\",";
   j += "\"trade_mode\":" + IntegerToString((int)AccountInfoInteger(ACCOUNT_TRADE_MODE)) + ",";
   j += "\"time_trade_server\":\"" + TimeToString(TimeTradeServer(), TIME_DATE | TIME_SECONDS) + "\",";
   j += "\"time_gmt\":\"" + TimeToString(TimeGMT(), TIME_DATE | TIME_SECONDS) + "\",";
   j += "\"finished_server\":\"" + TimeToString(TimeCurrent(), TIME_DATE | TIME_SECONDS) + "\",";
   j += "\"clock_rule\":\"America/New_York+7h\",";
   j += "\"clock_rule_version\":1,";
   j += "\"rows\":" + IntegerToString(g_total_rows) + ",";
   j += "\"rows_by_country\":" + CountryRowsJson() + ",";
   j += "\"countries_requested\":" + StringArrayJson(g_requested_countries) + ",";
   j += "\"countries_resolved\":" + StringArrayJson(g_resolved_countries) + ",";
   j += "\"countries_missing\":" + StringArrayJson(g_missing_countries) + ",";
   j += "\"duplicate_values\":" + IntegerToString(g_duplicate_values) + ",";
   j += "\"metadata_missing\":" + IntegerToString(g_metadata_missing) + ",";
   j += "\"failed_queries\":" + IntegerToString(g_failed_queries) + ",";
   j += "\"valid_empty_chunks\":" + IntegerToString(g_valid_empty_chunks) + ",";
   j += "\"chunks_exported\":" + IntegerToString(g_chunks_exported) + ",";
   j += "\"first_time_server\":\"" + JEsc(g_first_time) + "\",";
   j += "\"last_time_server\":\"" + JEsc(g_last_time) + "\",";
   j += "\"csv_file\":\"" + JEsc(g_csv_name) + "\",";
   j += "\"csv_sha256\":\"" + JEsc(g_csv_sha) + "\"";
   j += "}";
   FileWriteString(h, j + "\r\n");
   FileClose(h);
   Print("Wrote ", path, " ok=", ok, " rows=", g_total_rows, " run_id=", run_id);
  }

void OnStart()
  {
   string broker = InpBroker;
   StringTrimLeft(broker);
   StringTrimRight(broker);
   StringToLower(broker);
   if(StringLen(broker) == 0)
     {
      Print("FATAL: InpBroker is required");
      return;
     }
   FolderCreate("mt5_arch");
   FolderCreate(InpOutDir);

   string challenge_raw = ReadTextFileRaw(InpChallengeFile);
   string run_id = ExtractJsonString(challenge_raw, "run_id");
   if(StringLen(run_id) == 0)
     {
      Print("FATAL: missing/invalid calendar challenge run_id path=", InpChallengeFile);
      WriteCompletion(false, broker, challenge_raw, "");
      return;
     }

   datetime to = InpTo;
   datetime now = TimeCurrent();
   if(to <= 0 || to > now)
      to = now;
   datetime from = InpFrom;
   if(from <= 0)
      from = D'2015.01.01 00:00:00';
   if(from > to)
     {
      Print("FATAL: InpFrom > InpTo");
      WriteCompletion(false, broker, challenge_raw, run_id);
      return;
     }

   string codes[];
   int want_n = StringSplit(InpCountries, ',', codes);
   MqlCalendarCountry all_countries[];
   ResetLastError();
   int n_countries = CalendarCountries(all_countries);
   int countries_err = GetLastError();
   Print("CalendarCountries total=", n_countries, " err=", countries_err);
   if(n_countries < 0 || countries_err != 0)
      g_failed_queries++;

   string csv_name = "calendar_values_" + TimeToString(from, TIME_DATE) + "_" +
                     TimeToString(to, TIME_DATE) + ".csv";
   string csv_path = InpOutDir + "\\" + csv_name;
   int hcsv = FileOpen(csv_path, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(hcsv == INVALID_HANDLE)
     {
      Print("FATAL: CSV open fail err=", GetLastError(), " path=", csv_path);
      WriteCompletion(false, broker, challenge_raw, run_id);
      return;
     }
   FileWriteString(hcsv,
      "value_id,event_id,event_code,event_name,country_code,currency,importance," +
      "event_type,sector,frequency,time_mode,unit,multiplier,digits,time_server," +
      "period,revision,actual,forecast,prev,revised_prev,impact_type\r\n");

   long seen_ids[];
   for(int wi = 0; wi < want_n; wi++)
     {
      string code = codes[wi];
      StringTrimLeft(code);
      StringTrimRight(code);
      StringToUpper(code);
      if(StringLen(code) == 0)
         continue;
      AddString(g_requested_countries, code);
      int country_idx = -1;
      for(int ci = 0; ci < n_countries; ci++)
        {
         if(StringCompare(all_countries[ci].code, code, false) == 0)
           {
            country_idx = ci;
            break;
           }
        }
      if(country_idx < 0)
        {
         AddString(g_missing_countries, code);
         g_failed_queries++;
         Print("WARN requested country missing from CalendarCountries: ", code);
         continue;
        }
      AddString(g_resolved_countries, code);

      MqlCalendarEvent events[];
      ResetLastError();
      int n_events = CalendarEventByCountry(code, events);
      int ev_err = GetLastError();
      Print("CalendarEventByCountry ", code, " events=", n_events, " err=", ev_err);
      if(n_events < 0 || ev_err != 0)
        {
         g_failed_queries++;
         continue;
        }
      if(n_events == 0)
        {
         Print("CalendarEventByCountry ", code, " empty (err=0)");
         continue;
        }

      datetime chunk_from = from;
      while(chunk_from <= to)
        {
         MqlDateTime chunk_dt;
         TimeToStruct(chunk_from, chunk_dt);
         int year = chunk_dt.year;
         datetime next_year = StringToTime(IntegerToString(year + 1) + ".01.01 00:00:00");
         datetime chunk_to = next_year - 1;
         if(chunk_to > to)
            chunk_to = to;
         MqlCalendarValue values[];
         ResetLastError();
         int n_values = CalendarValueHistory(values, chunk_from, chunk_to, code);
         int vin_err = GetLastError();
         Print("CalendarValueHistory ", code, " ", TimeToString(chunk_from, TIME_DATE),
               "..", TimeToString(chunk_to, TIME_DATE), " values=", n_values,
               " err=", vin_err);
         if(n_values < 0 || vin_err != 0)
           {
            g_failed_queries++;
           }
         else if(n_values == 0)
           {
            g_valid_empty_chunks++;
           }
         else
           {
            g_chunks_exported++;
            for(int vi = 0; vi < n_values; vi++)
              {
               MqlCalendarEvent ev;
               if(!FindEvent(values[vi].event_id, events, ev))
                 {
                  g_metadata_missing++;
                  Print("WARN event metadata missing event_id=", values[vi].event_id,
                        " country=", code);
                  continue;
                 }
               if((int)ev.importance < (int)InpMinImportance)
                  continue;
               if(SeenValue(values[vi].id, seen_ids))
                 {
                  g_duplicate_values++;
                  continue;
                 }
               int seen_n = ArraySize(seen_ids);
               ArrayResize(seen_ids, seen_n + 1);
               seen_ids[seen_n] = (long)values[vi].id;
               string line = ValueCsv(values[vi], ev, code, all_countries[country_idx].currency);
               FileWriteString(hcsv, line + "\r\n");
               g_total_rows++;
               AddCountryRow(code);
               string ts = TimeToString(values[vi].time, TIME_DATE | TIME_SECONDS);
               if(StringLen(g_first_time) == 0 || values[vi].time < StringToTime(g_first_time))
                  g_first_time = ts;
               if(StringLen(g_last_time) == 0 || values[vi].time > StringToTime(g_last_time))
                  g_last_time = ts;
              }
           }
         if(chunk_to >= to)
            break;
         chunk_from = chunk_to + 1;
        }
     }
   FileClose(hcsv);

   g_csv_name = csv_name;
   g_csv_sha = Sha256File(csv_path);
   bool ok = (g_total_rows > 0 && StringLen(g_csv_sha) == 64 &&
              g_failed_queries == 0 && g_metadata_missing == 0 &&
              ArraySize(g_missing_countries) == 0);
   WriteCompletion(ok, broker, challenge_raw, run_id);
   Print("ExportEconomicCalendar done ok=", ok, " rows=", g_total_rows,
         " failed_queries=", g_failed_queries, " metadata_missing=", g_metadata_missing,
         " csv=", csv_name, " NO ORDERS");
  }
//+------------------------------------------------------------------+
