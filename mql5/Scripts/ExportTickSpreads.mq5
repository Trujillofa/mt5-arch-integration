//+------------------------------------------------------------------+
//| ExportTickSpreads.mq5                                            |
//| Read-only tick-spread exporter. No OrderSend.                   |
//| Samples real tick bid/ask spreads one day at a time via         |
//| CopyTicksRange(COPY_TICKS_INFO) and aggregates into             |
//| (symbol, ISO weekday 1..7, UTC hour 0..23) buckets.             |
//| time_server is converted to UTC with the ET+7 per-date US DST   |
//| rule (same rule as MT-1 calendar: server = America/New_York+7h).|
//+------------------------------------------------------------------+
#property copyright "mt5-arch-integration"
#property version   "1.00"
#property script_show_inputs

#include <FxSymbolRegistry.mqh>

input string InpBroker = "";
input string InpSymbols = "AUDUSD,EURGBP,EURJPY,EURUSD,GBPJPY,GBPUSD,NZDJPY,NZDUSD,USDCAD,USDCHF,USDJPY,XAUUSD";
input int    InpDays = 60;
input string InpOutDir = "mt5_arch\\costs";
input string InpChallengeFile = "mt5_arch\\costs\\export_ticks_challenge.json";

class SpreadBucket
  {
public:
   long   count;
   double sum_spread;
   double sum_bid;
   double spreads[];

   SpreadBucket() { count = 0; sum_spread = 0.0; sum_bid = 0.0; }

   void Add(const double spread, const double bid)
     {
      int n = (int)count;
      int cap = ArraySize(spreads);
      if(n >= cap)
         ArrayResize(spreads, (cap < 64 ? 64 : cap * 2));
      spreads[n] = spread;
      count = n + 1;
      sum_spread += spread;
      sum_bid += bid;
     }
  };

string g_csv_name = "";
string g_csv_sha = "";
long   g_total_rows = 0;
string g_ok_symbols[];
string g_skip_symbols[];
double g_commission_per_lot = -1.0;
long   g_commission_samples = 0;
string g_commission_source = "null";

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

string Pad2(const int v)
  {
   return (v < 10 ? "0" : "") + IntegerToString(v);
  }

string DateTag(const datetime t)
  {
   MqlDateTime dt;
   TimeToStruct(t, dt);
   return IntegerToString(dt.year) + Pad2(dt.mon) + Pad2(dt.day);
  }

datetime StartOfDay(const datetime t)
  {
   MqlDateTime dt;
   TimeToStruct(t, dt);
   dt.hour = 0;
   dt.min = 0;
   dt.sec = 0;
   return StructToTime(dt);
  }

int DayOfWeekOf(const datetime t)
  {
   MqlDateTime dt;
   TimeToStruct(t, dt);
   return dt.day_of_week;  // 0 = Sunday
  }

datetime NthSunday(const int year, const int month, const int nth)
  {
   datetime first = StringToTime(IntegerToString(year) + "." + Pad2(month) + ".01 00:00:00");
   int dow = DayOfWeekOf(first);
   int first_sunday = 1 + ((7 - dow) % 7);
   int day = first_sunday + 7 * (nth - 1);
   return StringToTime(IntegerToString(year) + "." + Pad2(month) + "." + Pad2(day) + " 00:00:00");
  }

bool IsUsDstLocal(const datetime local_et)
  {
   MqlDateTime dt;
   TimeToStruct(local_et, dt);
   datetime start = NthSunday(dt.year, 3, 2) + 2 * 3600;
   datetime end = NthSunday(dt.year, 11, 1) + 2 * 3600;
   return (local_et >= start && local_et < end);
  }

//| server wall = America/New_York + 7h. UTC = server - 2h (EST) or - 3h (EDT).
datetime ServerToUtc(const datetime server_time)
  {
   datetime local_et = server_time - 7 * 3600;
   if(IsUsDstLocal(local_et))
      return server_time - 3 * 3600;
   return server_time - 2 * 3600;
  }

double MedianSorted(const double &vals[], const int n)
  {
   if(n <= 0)
      return 0.0;
   if(n % 2 == 1)
      return vals[n / 2];
   return (vals[n / 2 - 1] + vals[n / 2]) / 2.0;
  }

double PercentileSorted(const double &vals[], const int n, const double p)
  {
   if(n <= 0)
      return 0.0;
   int idx = (int)MathCeil(p * n) - 1;
   if(idx < 0)
      idx = 0;
   if(idx >= n)
      idx = n - 1;
   return vals[idx];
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

void AddString(string &arr[], const string value)
  {
   int n = ArraySize(arr);
   ArrayResize(arr, n + 1);
   arr[n] = value;
  }

void ReadCommission()
  {
   g_commission_per_lot = -1.0;
   g_commission_samples = 0;
   g_commission_source = "null";
   datetime now = TimeCurrent();
   datetime from = now - (datetime)(90L * 24L * 3600L);
   if(!HistorySelect(from, now))
     {
      Print("ReadCommission HistorySelect failed err=", GetLastError());
      return;
     }
   int total = HistoryDealsTotal();
   double vals[];
   int n = 0;
   for(int i = 0; i < total; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0)
         continue;
      double vol = HistoryDealGetDouble(ticket, DEAL_VOLUME);
      if(vol <= 0.0)
         continue;
      double comm = HistoryDealGetDouble(ticket, DEAL_COMMISSION);
      int idx = n;
      ArrayResize(vals, idx + 1);
      vals[idx] = MathAbs(comm) / vol;
      n++;
     }
   if(n <= 0)
     {
      g_commission_source = "null";
      Print("ReadCommission no deals in last 90 days -> commission null");
      return;
     }
   ArraySort(vals);
   g_commission_per_lot = MedianSorted(vals, n);
   g_commission_samples = n;
   g_commission_source = "deals";
   Print("ReadCommission samples=", n, " median_abs_usd_per_lot_per_side=",
         DoubleToString(g_commission_per_lot, 6));
  }

void WriteCompletion(const bool ok, const string broker,
                     const string challenge_raw, const string run_id)
  {
   string path = InpOutDir + "\\tick_spreads_complete.json";
   int h = FileOpen(path, FILE_WRITE | FILE_TXT | FILE_ANSI);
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
   j += "\"days\":" + IntegerToString(InpDays) + ",";
   j += "\"symbols_ok\":" + StringArrayJson(g_ok_symbols) + ",";
   j += "\"symbols_skipped\":" + StringArrayJson(g_skip_symbols) + ",";
   j += "\"rows\":" + IntegerToString(g_total_rows) + ",";
   j += "\"csv_file\":\"" + JEsc(g_csv_name) + "\",";
   j += "\"csv_sha256\":\"" + JEsc(g_csv_sha) + "\",";
   j += "\"commission_usd_per_lot_per_side\":";
   if(g_commission_per_lot < 0.0)
      j += "null,";
   else
      j += DoubleToString(g_commission_per_lot, 6) + ",";
   j += "\"commission_samples\":" + IntegerToString(g_commission_samples) + ",";
   j += "\"commission_source\":";
   if(g_commission_source == "deals")
      j += "\"deals\"";
   else
      j += "null";
   j += "}";
   FileWriteString(h, j + "\r\n");
   FileClose(h);
   Print("Wrote ", path, " ok=", ok, " rows=", g_total_rows, " run_id=", run_id);
  }

bool ExportSymbol(const string broker, const string requested,
                  const datetime from_day, const datetime to_day,
                  const int handle)
  {
   string resolved = FxResolveSymbol(broker, requested);
   if(StringLen(resolved) == 0 && SymbolSelect(requested, true))
      resolved = requested;
   if(StringLen(resolved) == 0)
     {
      Print("ExportSymbol skip ", requested, " — registry/SymbolSelect failed");
      AddString(g_skip_symbols, requested + ":unresolved");
      return false;
     }
   if(!SymbolSelect(resolved, true))
     {
      Print("ExportSymbol skip ", requested, " resolved=", resolved, " not selected");
      AddString(g_skip_symbols, requested + ":not_selected");
      return false;
     }
   int digits = (int)SymbolInfoInteger(resolved, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(resolved, SYMBOL_POINT);
   double contract = SymbolInfoDouble(resolved, SYMBOL_TRADE_CONTRACT_SIZE);
   if(point <= 0.0)
     {
      AddString(g_skip_symbols, requested + ":bad_point");
      return false;
     }
   double pip_points = (digits == 3 || digits == 5) ? 10.0 : 1.0;

   SpreadBucket *buckets[168];
   for(int i = 0; i < 168; i++)
      buckets[i] = new SpreadBucket();
   long symbol_ticks = 0;
   long copy_errors = 0;

   for(datetime day = from_day; day <= to_day; day += 86400)
     {
      ulong from_msc = (ulong)day * 1000UL;
      ulong to_msc = (ulong)(day + 86400) * 1000UL - 1UL;
      MqlTick ticks[];
      ResetLastError();
      int copied = CopyTicksRange(resolved, ticks, COPY_TICKS_INFO, from_msc, to_msc);
      if(copied < 0)
        {
         copy_errors++;
         Print("CopyTicksRange fail ", resolved, " day=", TimeToString(day, TIME_DATE),
               " err=", GetLastError());
         continue;
        }
      for(int ti = 0; ti < copied; ti++)
        {
         double bid = ticks[ti].bid;
         double ask = ticks[ti].ask;
         if(bid <= 0.0 || ask <= 0.0 || ask < bid)
            continue;
         datetime server_time = (datetime)(ticks[ti].time_msc / 1000UL);
         if(server_time <= 0)
            server_time = ticks[ti].time;
         datetime utc = ServerToUtc(server_time);
         MqlDateTime udt;
         TimeToStruct(utc, udt);
         int iso_dow = (udt.day_of_week == 0) ? 7 : udt.day_of_week;
         int bucket_idx = (iso_dow - 1) * 24 + udt.hour;
         double spread_points = (ask - bid) / point;
         buckets[bucket_idx].Add(spread_points, bid);
         symbol_ticks++;
        }
     }

   bool wrote_any = false;
   for(int b = 0; b < 168; b++)
     {
      SpreadBucket *bucket = buckets[b];
      if(bucket.count <= 0)
         continue;
      int n = (int)bucket.count;
      double vals[];
      ArrayResize(vals, n);
      ArrayCopy(vals, bucket.spreads, 0, 0, n);
      ArraySort(vals);
      double mean_pts = bucket.sum_spread / n;
      double mean_bid = bucket.sum_bid / n;
      double median_pts = MedianSorted(vals, n);
      double p90_pts = PercentileSorted(vals, n, 0.90);
      double mean_pips = mean_pts / pip_points;
      double median_pips = median_pts / pip_points;
      double p90_pips = p90_pts / pip_points;
      int iso_dow = (b / 24) + 1;
      int utc_hour = b % 24;
      string line = requested + "," + resolved + "," + IntegerToString(iso_dow) + "," +
                    IntegerToString(utc_hour) + "," + IntegerToString(bucket.count) + "," +
                    DoubleToString(mean_bid, 8) + "," +
                    DoubleToString(mean_pts, 6) + "," +
                    DoubleToString(median_pts, 6) + "," +
                    DoubleToString(p90_pts, 6) + "," +
                    DoubleToString(mean_pips, 6) + "," +
                    DoubleToString(median_pips, 6) + "," +
                    DoubleToString(p90_pips, 6) + "," +
                    IntegerToString(digits) + "," + DoubleToString(point, 8) + "," +
                    DoubleToString(contract, 2);
      FileWriteString(handle, line + "\r\n");
      g_total_rows++;
      wrote_any = true;
     }
   for(int i = 0; i < 168; i++)
      delete buckets[i];
   if(wrote_any)
     {
      AddString(g_ok_symbols, requested);
      Print("ExportTickSpreads ", requested, " resolved=", resolved,
            " ticks=", symbol_ticks, " copy_errors=", copy_errors);
     }
   else
     {
      AddString(g_skip_symbols, requested + ":no_ticks");
      Print("ExportTickSpreads skip ", requested, " — no ticks");
     }
   return wrote_any;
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
   if(InpDays <= 0)
     {
      Print("FATAL: InpDays must be positive");
      return;
     }
   FolderCreate("mt5_arch");
   FolderCreate(InpOutDir);

   string challenge_raw = ReadTextFileRaw(InpChallengeFile);
   string run_id = ExtractJsonString(challenge_raw, "run_id");
   if(StringLen(run_id) == 0)
     {
      Print("FATAL: missing/invalid tick challenge run_id path=", InpChallengeFile);
      WriteCompletion(false, broker, challenge_raw, "");
      return;
     }

   datetime now = TimeCurrent();
   datetime to_day = StartOfDay(now);
   datetime from_day = StartOfDay(now - (datetime)((long)InpDays * 86400L));

   string csv_name = "tick_spreads_" + broker + "_" + DateTag(from_day) + "_" +
                     DateTag(to_day) + ".csv";
   string csv_path = InpOutDir + "\\" + csv_name;
   int hcsv = FileOpen(csv_path, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(hcsv == INVALID_HANDLE)
     {
      Print("FATAL: CSV open fail err=", GetLastError(), " path=", csv_path);
      WriteCompletion(false, broker, challenge_raw, run_id);
      return;
     }
   FileWriteString(hcsv,
      "symbol,broker_symbol,weekday,utc_hour,tick_count,mean_bid,mean_spread_points," +
      "median_spread_points,p90_spread_points,mean_spread_pips,median_spread_pips," +
      "p90_spread_pips,digits,point,contract_size\r\n");

   string requested_list[];
   int ns = StringSplit(InpSymbols, ',', requested_list);
   for(int i = 0; i < ns; i++)
     {
      string req = requested_list[i];
      StringTrimLeft(req);
      StringTrimRight(req);
      StringToUpper(req);
      if(StringLen(req) == 0)
         continue;
      ExportSymbol(broker, req, from_day, to_day, hcsv);
     }
   FileClose(hcsv);

   ReadCommission();
   g_csv_name = csv_name;
   g_csv_sha = Sha256File(csv_path);
   bool ok = (g_total_rows > 0 && StringLen(g_csv_sha) == 64);
   WriteCompletion(ok, broker, challenge_raw, run_id);
   Print("ExportTickSpreads done ok=", ok, " rows=", g_total_rows,
         " symbols_ok=", ArraySize(g_ok_symbols),
         " skipped=", ArraySize(g_skip_symbols), " NO ORDERS");
  }
//+------------------------------------------------------------------+
