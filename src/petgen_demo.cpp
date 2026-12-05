#include <dasmig/petgen.hpp>
#include <emscripten/bind.h>
#include <charconv>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <string_view>
#include "demo_support.hpp"
#include "today.hpp"

namespace
{

bool init()
{
    // The singleton loads the compiled-in lite tier (DASMIG_PET_EMBED).
    return dasmig::ptg::instance().has_data();
}

int whole(const std::string& text, int lo, int hi, const char* message)
{
    int value{};
    const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
    if (result.ec != std::errc{} || result.ptr != text.data() + text.size() || value < lo || value > hi)
        throw std::invalid_argument(message);
    return value;
}

dasmig::pet_species species_of(const std::string& text)
{
    const auto species = dasmig::parse_pet_species(text);
    if (!species) throw std::invalid_argument("Unknown species: " + text + ".");
    return *species;
}

// The evidence behind the country's data, then the result under `key`.
template <typename Result>
std::string with_evidence(const std::string& country, const char* key, const Result& result)
{
    const auto evidence = dasmig::ptg::instance().evidence(country);
    dasmig::core::json_writer w;
    w.begin_object()
        .key("evidence")
        .begin_object()
        .field("population", evidence.population)
        .field("ownership", evidence.ownership)
        .field("species_mix", evidence.species_mix)
        .field("breed", evidence.breed)
        .field("age", evidence.age)
        .field("neuter", evidence.neuter)
        .field("colour", evidence.colour)
        .field("name", evidence.name)
        .field("chip", evidence.chip)
        .end_object()
        .key(key);
    result.to_json(w);
    w.end_object();
    return w.str();
}

// One pet. "" leaves a field to be drawn; kind and breed imply the species.
std::string pet(const std::string& country, const std::string& species, const std::string& kind,
                const std::string& breed, const std::string& sex, const std::string& age, const std::string& area,
                const std::string& language, bool safe, const std::string& date, std::uint64_t seed)
{
    dasmig::pet_request request;
    if (!country.empty()) request.country = country;
    if (!species.empty()) request.species = species_of(species);
    if (!kind.empty()) request.kind = kind;
    if (!breed.empty()) request.breed = breed;
    if (sex == "female") request.sex = dasmig::sex::female;
    else if (sex == "male") request.sex = dasmig::sex::male;
    else if (!sex.empty()) throw std::invalid_argument("Sex must be female or male.");
    if (!age.empty()) request.age = static_cast<std::uint8_t>(whole(age, 0, 80, "Age must be 0 to 80 years."));
    if (!area.empty()) request.area = area;
    if (!language.empty()) request.language = language;
    request.safe = safe;
    request.reference_date = date.empty() ? today() : parse_reference_date(date);
    const auto p = dasmig::ptg::instance().get_pet(request, seed);
    return with_evidence(p.country_code, "pet", p);
}

// A household's pets, possibly none. "" leaves an input out, and the area's rate stands.
std::string household(const std::string& country, const std::string& area, const std::string& dwelling,
                      const std::string& household_type, const std::string& size, const std::string& children,
                      const std::string& age, bool safe, const std::string& date, std::uint64_t seed)
{
    dasmig::household_pets_request request;
    if (!country.empty()) request.country = country;
    if (!area.empty()) request.area = area;
    if (!dwelling.empty()) request.dwelling_type = dwelling;
    if (!household_type.empty()) request.household_type = household_type;
    if (!size.empty())
        request.household_size = static_cast<std::uint8_t>(whole(size, 1, 30, "Household size must be 1 to 30."));
    if (!children.empty())
        request.children = static_cast<std::uint8_t>(whole(children, 0, 29, "Children must be 0 to 29."));
    if (!age.empty())
        request.anchor_age = static_cast<std::uint8_t>(whole(age, 16, 110, "The reference person's age must be 16 to 110."));
    request.safe = safe;
    request.reference_date = date.empty() ? today() : parse_reference_date(date);
    const auto h = dasmig::ptg::instance().get_household_pets(request, seed);
    return with_evidence(h.country_code, "household", h);
}

std::string generate_pet(const std::string& country, const std::string& species, const std::string& kind,
                         const std::string& breed, const std::string& sex, const std::string& age,
                         const std::string& area, const std::string& language, bool safe, const std::string& date)
{
    try
    {
        return pet(country, species, kind, breed, sex, age, area, language, safe, date,
                   dasmig::core::rng::entropy_seed());
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string generate_pet_seeded(const std::string& country, const std::string& species, const std::string& kind,
                                const std::string& breed, const std::string& sex, const std::string& age,
                                const std::string& area, const std::string& language, bool safe,
                                const std::string& date, const std::string& seed)
{
    try
    {
        return pet(country, species, kind, breed, sex, age, area, language, safe, date, parse_demo_seed(seed));
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string generate_household(const std::string& country, const std::string& area, const std::string& dwelling,
                               const std::string& household_type, const std::string& size,
                               const std::string& children, const std::string& age, bool safe,
                               const std::string& date)
{
    try
    {
        return household(country, area, dwelling, household_type, size, children, age, safe, date,
                         dasmig::core::rng::entropy_seed());
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string generate_household_seeded(const std::string& country, const std::string& area,
                                      const std::string& dwelling, const std::string& household_type,
                                      const std::string& size, const std::string& children, const std::string& age,
                                      bool safe, const std::string& date, const std::string& seed)
{
    try
    {
        return household(country, area, dwelling, household_type, size, children, age, safe, date,
                         parse_demo_seed(seed));
    }
    catch (const std::logic_error& error) { return demo_error(error.what()); }
    catch (const std::runtime_error& error) { return demo_error(error.what()); }
}

std::string supported_countries()
{
    dasmig::core::json_writer writer;
    writer.begin_array();
    for (const auto& code : dasmig::ptg::instance().countries()) writer.value(code);
    writer.end_array();
    return writer.str();
}

// A species' breeds (dogs and cats) as key and name, or its kinds (the smaller groups) as keys.
std::string breeds(const std::string& species)
{
    try
    {
        dasmig::core::json_writer writer;
        writer.begin_array();
        for (const auto& b : dasmig::ptg::instance().breeds(species_of(species)))
            writer.begin_object().field("key", b.key).field("name", b.name).end_object();
        writer.end_array();
        return writer.str();
    }
    catch (const std::logic_error&) { return "[]"; }
}

std::string kinds(const std::string& species)
{
    try
    {
        dasmig::core::json_writer writer;
        writer.begin_array();
        for (const auto& k : dasmig::ptg::instance().kinds(species_of(species))) writer.value(k);
        writer.end_array();
        return writer.str();
    }
    catch (const std::logic_error&) { return "[]"; }
}

} // namespace

EMSCRIPTEN_BINDINGS(petgen_demo)
{
    emscripten::function("init", &init);
    emscripten::function("supportedCountries", &supported_countries);
    emscripten::function("breeds", &breeds);
    emscripten::function("kinds", &kinds);
    emscripten::function("generatePet", &generate_pet);
    emscripten::function("generatePetSeeded", &generate_pet_seeded);
    emscripten::function("generateHousehold", &generate_household);
    emscripten::function("generateHouseholdSeeded", &generate_household_seeded);
}
