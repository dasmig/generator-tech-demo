#include <dasmig/esportsteamgen.hpp>
#include <emscripten/bind.h>
#include <charconv>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>
#include "demo_support.hpp"

namespace
{

bool init()
{
    // The singleton loads the compiled-in lite tier (DASMIG_ESPORTS_TEAM_NAME_EMBED).
    return dasmig::estg::instance().has_data();
}

int whole(const std::string& text, int lo, int hi, const char* message)
{
    int value{};
    const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
    if (result.ec != std::errc{} || result.ptr != text.data() + text.size() || value < lo || value > hi)
        throw std::invalid_argument(message);
    return value;
}

// The inputs a team and a league share. "" leaves a field to be drawn.
dasmig::esports_team_request team_request(const std::string& country, const std::string& region,
                                          const std::string& language, bool jokes)
{
    dasmig::esports_team_request request;
    if (!country.empty()) request.country = country;
    if (!region.empty())
    {
        const auto parsed = dasmig::parse_team_region(region);
        if (!parsed) throw std::invalid_argument("Region must be europe, americas or asia.");
        request.region = *parsed;
    }
    if (!language.empty()) request.language = language;
    if (!jokes) request.jokes = false;
    return request;
}

std::string teams_json(const std::vector<dasmig::esports_team>& teams)
{
    dasmig::core::json_writer w;
    w.begin_object().key("teams").begin_array();
    for (const auto& team : teams) team.to_json(w);
    w.end_array().end_object();
    return w.str();
}

// A league: `count` main teams in tier order, then the academies (a share of the count, in percent).
std::string league(const std::string& country, const std::string& region, const std::string& language, bool jokes,
                   const std::string& count, const std::string& academies, std::uint64_t seed)
{
    dasmig::league_request request;
    request.team = team_request(country, region, language, jokes);
    request.count = static_cast<std::size_t>(whole(count, 2, 64, "Teams must be 2 to 64."));
    request.academies = whole(academies, 0, 100, "Academies must be 0 to 100 percent.") / 100.0;
    return teams_json(dasmig::estg::instance().get_league(request, seed));
}

// One team, or a division of `parent` (of a drawn main team when `parent` is "").
std::string team(const std::string& country, const std::string& region, const std::string& language, bool jokes,
                 const std::string& tier, const std::string& shape, const std::string& division,
                 const std::string& parent, std::uint64_t seed)
{
    auto request = team_request(country, region, language, jokes);
    if (!tier.empty())
    {
        const auto parsed = dasmig::parse_team_tier(tier);
        if (!parsed) throw std::invalid_argument("Tier must be elite, pro, challenger or amateur.");
        request.tier = *parsed;
    }
    if (!shape.empty())
    {
        const auto parsed = dasmig::parse_team_shape(shape);
        if (!parsed) throw std::invalid_argument("Unknown shape: " + shape + ".");
        request.shape = *parsed;
    }
    if (!division.empty())
    {
        const auto parsed = dasmig::parse_team_division(division);
        if (!parsed) throw std::invalid_argument("Division must be main, academy, female or former.");
        request.division = *parsed;
    }
    if (!parent.empty())
    {
        if (request.division == dasmig::team_division::main)
            throw std::invalid_argument("A parent team needs a division: academy, women's or former.");
        request.parent = parent;
    }
    return dasmig::estg::instance().get_team(request, seed).to_json();
}

std::string generate_league(const std::string& country, const std::string& region, const std::string& language,
                            bool jokes, const std::string& count, const std::string& academies)
{
    try
    {
        return league(country, region, language, jokes, count, academies, dasmig::core::rng::entropy_seed());
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string generate_league_seeded(const std::string& country, const std::string& region, const std::string& language,
                                   bool jokes, const std::string& count, const std::string& academies,
                                   const std::string& seed)
{
    try
    {
        return league(country, region, language, jokes, count, academies, parse_demo_seed(seed));
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string generate_team(const std::string& country, const std::string& region, const std::string& language,
                          bool jokes, const std::string& tier, const std::string& shape, const std::string& division,
                          const std::string& parent)
{
    try
    {
        return team(country, region, language, jokes, tier, shape, division, parent,
                    dasmig::core::rng::entropy_seed());
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string generate_team_seeded(const std::string& country, const std::string& region, const std::string& language,
                                 bool jokes, const std::string& tier, const std::string& shape,
                                 const std::string& division, const std::string& parent, const std::string& seed)
{
    try
    {
        return team(country, region, language, jokes, tier, shape, division, parent, parse_demo_seed(seed));
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

// A name a player typed: whether the library would refuse it as real, and the tag it would give it.
std::string check_name(const std::string& name, const std::string& tag_length)
{
    try
    {
        const auto& gen = dasmig::estg::instance();
        const auto length = static_cast<std::uint8_t>(whole(tag_length, 2, 5, "Tag length must be 2 to 5."));
        dasmig::core::json_writer w;
        w.begin_object().field("name", name).field("real", gen.is_real(name)).field("tag", gen.get_tag(name, length));
        w.end_object();
        return w.str();
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
}

} // namespace

EMSCRIPTEN_BINDINGS(esportsgen_demo)
{
    emscripten::function("init", &init);
    emscripten::function("generateLeague", &generate_league);
    emscripten::function("generateLeagueSeeded", &generate_league_seeded);
    emscripten::function("generateTeam", &generate_team);
    emscripten::function("generateTeamSeeded", &generate_team_seeded);
    emscripten::function("checkName", &check_name);
}
